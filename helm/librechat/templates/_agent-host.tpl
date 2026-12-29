{{/* Keep the suffix even when the application name reaches 63 characters. */}}
{{- define "librechat.agentHost.fullname" -}}
{{- $base := include "librechat.fullname" . -}}
{{- $name := printf "%s-agent-host" $base -}}
{{- if gt (len $name) 63 -}}
{{- $name = printf "%s-agent-host-%s" ($base | trunc 43 | trimSuffix "-") ($base | sha256sum | trunc 8) -}}
{{- end -}}
{{- $name -}}
{{- end }}

{{- define "librechat.agentHost.selectorLabels" -}}
app.kubernetes.io/name: {{ include "librechat.agentHost.fullname" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "librechat.agentHost.labels" -}}
{{- include "librechat.standardLabels" (dict "root" . "selectorLabels" (include "librechat.agentHost.selectorLabels" .)) }}
{{- end }}

{{- define "librechat.agentHost.port" -}}
{{- int (dig "port" 3081 (default dict .Values.agentHost.service)) -}}
{{- end }}

{{- define "librechat.agentHost.serviceAccountName" -}}
{{- $account := default dict .Values.agentHost.serviceAccount -}}
{{- if dig "create" true $account -}}
{{- $account.name | default (include "librechat.agentHost.fullname" .) -}}
{{- else -}}
{{- $account.name | default "default" -}}
{{- end -}}
{{- end }}

{{/* The file the web process reads the shared token from, as `tokenFile` in librechat.yaml names it. */}}
{{- define "librechat.agentHost.tokenFile" -}}
/etc/librechat/agent-host/token
{{- end }}

{{- define "librechat.agentHost.tokenMount" -}}
- name: agent-host-token
  mountPath: {{ include "librechat.agentHost.tokenFile" . | dir }}
  readOnly: true
{{- end }}

{{/* The run process has it in its environment, which its copy of `node` keeps to itself. */}}
{{- define "librechat.agentHost.tokenEnv" -}}
{{- $token := default dict .Values.agentHost.tokenSecret -}}
- name: AGENT_HOST_TOKEN
  valueFrom:
    secretKeyRef:
      name: {{ required "agentHost.tokenSecret.name is required: a Secret with a random token of 32 characters or more" $token.name | quote }}
      key: {{ dig "key" "token" $token | quote }}
{{- end }}

{{- define "librechat.agentHost.tokenVolume" -}}
{{- $token := default dict .Values.agentHost.tokenSecret -}}
- name: agent-host-token
  secret:
    secretName: {{ required "agentHost.tokenSecret.name is required: a Secret with a random token of 32 characters or more" $token.name | quote }}
    items:
      - key: {{ dig "key" "token" $token | quote }}
        path: {{ include "librechat.agentHost.tokenFile" . | base }}
{{- end }}

{{/* What librechat.yaml has to hold, for messages and notes. */}}
{{- define "librechat.agentHost.exampleConfig" -}}
endpoints:
  agents:
    host:
      url: http://{{ include "librechat.agentHost.fullname" . }}:{{ include "librechat.agentHost.port" . }}
      webUrl: http://{{ include "librechat.fullname" . }}:{{ include "librechat.servicePort" . }}
      tokenFile: {{ include "librechat.agentHost.tokenFile" . }}
{{- end }}

{{/*
Both processes take the address of the other from librechat.yaml. Without it runs would stay in
the web process and the run process would not start. An existing ConfigMap cannot be read here.
*/}}
{{- define "librechat.agentHost.validateConfig" -}}
{{- if not .Values.librechat.existingConfigYaml -}}
{{- $config := .Values.librechat.configYamlContent | default "" | fromYaml -}}
{{- $agents := default dict (default dict $config.endpoints).agents -}}
{{- $settings := default dict (default dict $agents).host -}}
{{- if or (not $settings.url) (not $settings.webUrl) (ne (toString $settings.tokenFile) (include "librechat.agentHost.tokenFile" .)) -}}
{{- fail (printf "agentHost.enabled needs this in librechat.configYamlContent:\n\n%s\n" (include "librechat.agentHost.exampleConfig" .)) -}}
{{- end -}}
{{- end -}}
{{- end }}

{{/*
Whether both processes mount the image volume. Only the operator knows where files are stored, so
the choice has to be made, and one volume in two pods has to allow it.
*/}}
{{- define "librechat.agentHost.sharesImages" -}}
{{- $volume := .Values.librechat.imageVolume -}}
{{- if $volume.enabled -}}
{{- $shared := .Values.agentHost.sharedImageVolume -}}
{{- if not (kindIs "bool" $shared) -}}
{{- fail "Set agentHost.sharedImageVolume: true when files are stored locally, false when they are in S3, Azure or Firebase" -}}
{{- end -}}
{{- if and $shared (ne $volume.accessModes "ReadWriteMany") -}}
{{- fail "agentHost.sharedImageVolume needs librechat.imageVolume.accessModes: ReadWriteMany" -}}
{{- end -}}
{{- if $shared -}}
{{- range $where, $mounts := dict "volumeMounts" .Values.volumeMounts "agentHost.volumeMounts" .Values.agentHost.volumeMounts -}}
{{- $found := false -}}
{{- range $mounts -}}{{- if eq (.mountPath | trimSuffix "/") "/app/uploads" -}}{{- $found = true -}}{{- end -}}{{- end -}}
{{- if not $found -}}
{{- fail (printf "Files stored locally are also in /app/uploads: mount the same ReadWriteMany volume there in both Deployments, %s has none" $where) -}}
{{- end -}}
{{- end -}}
true
{{- end -}}
{{- end -}}
{{- end }}

{{/*
The web process's plain settings, so that a run finds the same ones there, with
agentHost.configEnv on top. Left out is what only the web process uses or what the run process has
of its own; secrets of the run process come from agentHost.existingSecretName. OpenID sign-in is the web
process's alone.
*/}}
{{- define "librechat.agentHost.configEnv" -}}
{{- $web := include (print .Template.BasePath "/configmap-env.yaml") . | fromYaml -}}
{{- $own := list
  "HOST" "PORT" "MONGO_URI" "MONGODB_ROOT_PASSWORD" "CREDS_KEY" "CREDS_KEY_PREVIOUS" "CREDS_IV"
  "JWT_SECRET" "JWT_REFRESH_SECRET" "MEILI_MASTER_KEY" "RAG_JWT_SECRET"
  "CODEAPI_JWT_PRIVATE_KEY" "CODEAPI_JWT_PRIVATE_KEY_BASE64" "CODEAPI_JWT_PRIVATE_JWK_JSON"
  "SAML_SESSION_SECRET" "LDAP_BIND_CREDENTIALS"
  "ADMIN_PANEL_SESSION_SECRET" "APPLE_PRIVATE_KEY_PATH"
  "DISCORD_CLIENT_SECRET" "FACEBOOK_CLIENT_SECRET" "GITHUB_CLIENT_SECRET" "GOOGLE_CLIENT_SECRET"
  "EMAIL_PASSWORD" "MAILGUN_API_KEY" "RUM_PROXY_AUTHORIZATION" "CODE_BRIDGE_ADMIN_TOKEN"
  "CHANNEL_SERVICE_TOKEN" "DISCORD_SERVICE_TOKEN" "DISCORD_EDGE_SIGNING_KEY"
-}}
{{- $env := dict -}}
{{- range $key, $value := default dict $web.data -}}
{{- if not (or (has $key $own) (hasPrefix "OPENID_" $key)) -}}{{- $_ := set $env $key $value -}}{{- end -}}
{{- end -}}
{{- range $key, $value := default dict .Values.agentHost.configEnv -}}
{{- $_ := set $env $key (toString $value) -}}
{{- end -}}
{{- toYaml $env -}}
{{- end }}

{{/* Whether the run process uses the bundled Redis with its generated password. */}}
{{- define "librechat.agentHost.bundledRedisPassword" -}}
{{- if include "librechat.bundledRedisAuth" . -}}
{{- $names := keys (default dict .Values.agentHost.configEnv) -}}
{{- range .Values.agentHost.env -}}{{- $names = append $names .name -}}{{- end -}}
{{- if not (or (has "REDIS_URI" $names) (has "REDIS_PASSWORD" $names)) -}}true{{- end -}}
{{- end -}}
{{- end }}

{{/* Non-empty defaults for a host first enabled during an upgrade with --reuse-values. */}}
{{- define "librechat.agentHost.defaults" -}}
lifecycle:
  preStop:
    exec:
      command: [sleep, "5"]
startupProbe:
  httpGet: {path: /livez, port: http}
  periodSeconds: 5
  failureThreshold: 60
livenessProbe:
  httpGet: {path: /livez, port: http}
  periodSeconds: 10
  timeoutSeconds: 5
  failureThreshold: 6
readinessProbe:
  httpGet: {path: /readyz, port: http}
  periodSeconds: 5
  timeoutSeconds: 5
resources: {}
{{- end }}
