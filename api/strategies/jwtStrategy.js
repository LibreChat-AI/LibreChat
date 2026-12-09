const { logger, runAsSystem } = require('@librechat/data-schemas');
const { CacheKeys, SystemRoles } = require('librechat-data-provider');
const { Strategy: JwtStrategy, ExtractJwt } = require('passport-jwt');
const {
  loadJwtUser,
  isTokenRetired,
  getAuthUserDocCacheMode,
  allowsTriggerBearer,
  selectTriggerJwtKey,
  continueAfterBearerRetirement,
} = require('@librechat/api');
const { getUserById, updateUser } = require('~/models');
const getLogStores = require('~/cache/getLogStores');

// JWT strategy
const jwtLogin = () =>
  new JwtStrategy(
    {
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      secretOrKeyProvider: (req, _token, done) =>
        done(null, selectTriggerJwtKey(req, process.env.JWT_SECRET)),
      passReqToCallback: true,
    },
    async (req, payload, done) => {
      try {
        if (!allowsTriggerBearer(payload?.scope, req)) {
          done(null, false, { message: 'Agent trigger token is not valid for this endpoint' });
          return;
        }
        const { user, deleting, remember } = await loadJwtUser(payload?.id, {
          getUserById,
          cacheMode: getAuthUserDocCacheMode(),
          getCacheStore: () => getLogStores(CacheKeys.AUTH_USER_DOC),
        });
        if (deleting) {
          done(null, false, {
            message: 'Account deletion is in progress',
            code: 'ACCOUNT_DELETION_IN_PROGRESS',
          });
          return;
        }
        if (user) {
          return await continueAfterBearerRetirement(
            user,
            { issuedAt: payload?.iat, issuedAtMs: payload?.issuedAtMs },
            'jwt',
            payload?.id,
            done,
            (message) => logger.warn(message),
            async () => {
              user.id = user._id.toString();
              /** Absent on the full doc means local user; null skips getUserPrincipals' fallback lookup */
              user.idOnTheSource ??= null;
              const roleMissing = !user.role;
              if (roleMissing) {
                user.role = SystemRoles.USER;
                await runAsSystem(() => updateUser(user.id, { role: user.role }));
              }
              await remember(roleMissing);
              done(null, user);
            },
            isTokenRetired,
          );
        } else {
          logger.warn('[jwtLogin] JwtStrategy => no user found');
          done(null, false);
        }
      } catch (err) {
        done(err, false);
      }
    },
  );

module.exports = jwtLogin;
