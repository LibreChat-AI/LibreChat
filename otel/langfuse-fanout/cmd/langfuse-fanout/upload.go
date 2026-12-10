package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

const (
	uploadIDVersion         = "v2-"
	uploadPlanLifetime      = time.Hour
	uploadSettlementTimeout = 2 * time.Second
	defaultUpstreamTimeout  = 30 * time.Second
)

type uploadDestination struct {
	Name      string `json:"name"`
	UploadURL string `json:"uploadUrl"`
}

type uploadPlan struct {
	ExpiresAt     time.Time           `json:"expiresAt"`
	Destinations  []uploadDestination `json:"destinations"`
	ContentLength int64               `json:"contentLength"`
}

type uploadClaim struct {
	plan       uploadPlan
	token      string
	deadline   time.Time
	retryAfter time.Duration
}

type uploadPlanStore interface {
	Put(ctx context.Context, uploadID string, plan uploadPlan) error
	Claim(ctx context.Context, uploadID string, lease time.Duration) (uploadClaim, error)
	Finish(ctx context.Context, uploadID, token string, ack bool) (bool, error)
	Ping(ctx context.Context) error
	Close() error
}

func uploadLease(upstream time.Duration) time.Duration {
	if upstream <= 0 {
		upstream = defaultUpstreamTimeout
	}
	// Budget time for both the inbound body and the parallel storage requests.
	return 2*min(upstream, uploadPlanLifetime/2) + uploadSettlementTimeout
}

type redisUploadPlanStore struct {
	client *redis.Client
	prefix string
}

func newRedisUploadPlanStore(cfg redisConfig) (*redisUploadPlanStore, error) {
	options, err := redis.ParseURL(cfg.uri)
	if err != nil {
		return nil, fmt.Errorf("parse LANGFUSE_FANOUT_REDIS_URI: %w", err)
	}
	if cfg.username != "" {
		options.Username = cfg.username
	}
	if cfg.password != "" {
		options.Password = cfg.password
	}
	options.ContextTimeoutEnabled = true
	client := redis.NewClient(options)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := client.Ping(ctx).Err(); err != nil {
		_ = client.Close()
		return nil, fmt.Errorf("ping Redis: %w", err)
	}
	return &redisUploadPlanStore{
		client: client,
		prefix: normalizeRedisKeyPrefix(cfg.keyPrefix),
	}, nil
}

func (s *redisUploadPlanStore) Put(ctx context.Context, uploadID string, plan uploadPlan) error {
	if !strings.HasPrefix(uploadID, uploadIDVersion) || !validUploadID(uploadID) {
		return errors.New("invalid upload id")
	}
	if !time.Now().Before(plan.ExpiresAt) {
		return errors.New("upload plan already expired")
	}
	body, err := json.Marshal(plan)
	if err != nil {
		return err
	}
	return s.client.Do(ctx, "SET", s.key(uploadID), body, "PXAT", plan.ExpiresAt.UnixMilli()).Err()
}

func (s *redisUploadPlanStore) Claim(ctx context.Context, uploadID string, lease time.Duration) (uploadClaim, error) {
	if !validUploadID(uploadID) {
		return uploadClaim{}, nil
	}
	token, err := randomID()
	if err != nil {
		return uploadClaim{}, err
	}
	key := s.key(uploadID)
	keys := []string{key, key + ":claim"}
	if !strings.HasPrefix(uploadID, uploadIDVersion) {
		keys = append(keys, s.prefix+":media-upload:"+uploadID)
	}
	started := time.Now()
	result, err := redisClaimScript.Run(ctx, s.client, keys, token, max(1, lease.Milliseconds())).Slice()
	if err != nil {
		return uploadClaim{}, err
	}
	if len(result) < 1 || len(result) > 2 {
		return uploadClaim{}, errors.New("invalid Redis upload claim result")
	}
	millis, ok := result[0].(int64)
	if !ok || millis < 0 {
		return uploadClaim{}, errors.New("invalid Redis upload claim lifetime")
	}
	remaining := time.Duration(millis) * time.Millisecond
	if remaining == 0 {
		return uploadClaim{}, nil
	}
	if len(result) == 1 {
		return uploadClaim{retryAfter: remaining}, nil
	}
	body, ok := result[1].(string)
	if !ok {
		return uploadClaim{}, errors.New("invalid Redis upload claim plan")
	}
	var plan uploadPlan
	if err := json.Unmarshal([]byte(body), &plan); err != nil {
		return uploadClaim{}, err
	}
	deadline := started.Add(remaining)
	if plan.ExpiresAt.Before(deadline) {
		deadline = plan.ExpiresAt
	}
	return uploadClaim{plan: plan, token: token, deadline: deadline}, nil
}

func (s *redisUploadPlanStore) Finish(ctx context.Context, uploadID, token string, ack bool) (bool, error) {
	key := s.key(uploadID)
	mode := "release"
	if ack {
		mode = "ack"
	}
	finished, err := redisFinishScript.Run(ctx, s.client, []string{key, key + ":claim"}, token, mode).Int64()
	return finished == 1, err
}

func (s *redisUploadPlanStore) Ping(ctx context.Context) error {
	return s.client.Ping(ctx).Err()
}

func (s *redisUploadPlanStore) Close() error {
	return s.client.Close()
}

func (s *redisUploadPlanStore) key(uploadID string) string {
	return s.prefix + ":media-upload:v2:" + uploadID
}

// Moving an unconsumed legacy plan and claiming it is atomic with the old replica's take.
// No v2 plan is ever written back to the legacy namespace.
var redisClaimScript = redis.NewScript(`
local ttl = redis.call("PTTL", KEYS[1])
if ttl == -2 and KEYS[3] then
  ttl = redis.call("PTTL", KEYS[3])
  if ttl > 0 then
    redis.call("RENAME", KEYS[3], KEYS[1])
  end
end
if ttl <= 0 then
  return {0}
end
local remaining = redis.call("PTTL", KEYS[2])
if remaining >= 0 then
  if redis.call("GET", KEYS[2]) == ARGV[1] then
    return {math.max(1, remaining), redis.call("GET", KEYS[1])}
  end
  return {math.max(1, remaining)}
end
remaining = math.min(ttl, tonumber(ARGV[2]))
redis.call("SET", KEYS[2], ARGV[1], "PX", remaining)
return {remaining, redis.call("GET", KEYS[1])}
`)

var redisFinishScript = redis.NewScript(`
if redis.call("GET", KEYS[2]) ~= ARGV[1] or redis.call("EXISTS", KEYS[1]) == 0 then
  return 0
end
if ARGV[2] == "ack" then
  redis.call("DEL", KEYS[1])
end
redis.call("DEL", KEYS[2])
return 1
`)

func normalizeRedisKeyPrefix(value string) string {
	value = strings.TrimSpace(value)
	if value == "" {
		return "langfuse-fanout"
	}
	return strings.TrimRight(value, ":")
}

func validUploadID(value string) bool {
	value = strings.TrimPrefix(value, uploadIDVersion)
	if value == "" || len(value) > 128 {
		return false
	}
	for _, r := range value {
		switch {
		case r >= 'a' && r <= 'f':
		case r >= '0' && r <= '9':
		default:
			return false
		}
	}
	return true
}
