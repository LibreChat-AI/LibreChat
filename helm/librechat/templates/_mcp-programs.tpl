{{/*
The settings of `mcpPrograms` in values.yaml. They live here, so that an upgrade with --reuse-values
from a release without them works too.
*/}}
{{- define "librechat.mcpPrograms.defaults" -}}
enabled: false
tokenSecret:
  name: ""
  key: token
separateUsers: true
keepHours: 24
listenAddress: 0.0.0.0
port: 3082
storage:
  sizeLimit: 5Gi
  existingClaim: ""
networkPolicy:
  enabled: true
  egress: []
resources:
  requests:
    cpu: 50m
    memory: 128Mi
{{- end }}

{{- define "librechat.mcpPrograms.settings" -}}
{{- mustMergeOverwrite (include "librechat.mcpPrograms.defaults" . | fromYaml) (deepCopy (default dict .Values.mcpPrograms)) | toYaml -}}
{{- end }}

{{/* Not empty when the programs run in a Deployment of their own. */}}
{{- define "librechat.mcpPrograms.enabled" -}}
{{- if (.Values.mcpPrograms).enabled }}true{{ end -}}
{{- end }}

{{/* Keep the suffix even when the application name reaches 63 characters. */}}
{{- define "librechat.mcpPrograms.fullname" -}}
{{- $base := include "librechat.fullname" . -}}
{{- $name := printf "%s-mcp-programs" $base -}}
{{- if gt (len $name) 63 -}}
{{- $name = printf "%s-mcp-programs-%s" ($base | trunc 41 | trimSuffix "-") ($base | sha256sum | trunc 8) -}}
{{- end -}}
{{- $name -}}
{{- end }}

{{- define "librechat.mcpPrograms.selectorLabels" -}}
app.kubernetes.io/name: {{ include "librechat.mcpPrograms.fullname" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "librechat.mcpPrograms.labels" -}}
{{- include "librechat.standardLabels" (dict "root" . "selectorLabels" (include "librechat.mcpPrograms.selectorLabels" .)) }}
{{- end }}

{{- define "librechat.mcpPrograms.port" -}}
{{- int (include "librechat.mcpPrograms.settings" . | fromYaml).port -}}
{{- end }}

{{/* What LibreChat and the agent host need: the address, and the token in a file. */}}
{{- define "librechat.mcpPrograms.url" -}}
http://{{ include "librechat.mcpPrograms.fullname" . }}:{{ include "librechat.mcpPrograms.port" . }}
{{- end }}

{{- define "librechat.mcpPrograms.tokenFile" -}}
/run/mcp-programs-token/token
{{- end }}

{{- define "librechat.mcpPrograms.tokenMount" -}}
- name: mcp-programs-token
  mountPath: {{ include "librechat.mcpPrograms.tokenFile" . | dir }}
  readOnly: true
{{- end }}

{{- define "librechat.mcpPrograms.tokenVolume" -}}
{{- $token := (include "librechat.mcpPrograms.settings" . | fromYaml).tokenSecret -}}
- name: mcp-programs-token
  secret:
    secretName: {{ required "mcpPrograms.tokenSecret.name is required: a Secret with a random token of 32 characters or more" $token.name | quote }}
    items:
      - key: {{ $token.key | quote }}
        path: {{ include "librechat.mcpPrograms.tokenFile" . | base }}
{{- end }}

{{/*
The service starts as root to give each program a user of its own. The programs have no capability.
With `separateUsers: false` everything runs as one ordinary user, which strict clusters ask for.
*/}}
{{- define "librechat.mcpPrograms.securityContext" -}}
allowPrivilegeEscalation: false
capabilities:
  drop: [ALL]
  {{- if .add }}
  add: [CHOWN, DAC_OVERRIDE, KILL, SETGID, SETUID]
  {{- end }}
privileged: false
readOnlyRootFilesystem: true
runAsGroup: {{ .separate | ternary 0 1000 }}
runAsNonRoot: {{ not .separate }}
runAsUser: {{ .separate | ternary 0 1000 }}
seccompProfile:
  type: RuntimeDefault
{{- end }}
