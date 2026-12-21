{{- define "tucano.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "tucano.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name (include "tucano.name" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "tucano.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
app.kubernetes.io/name: {{ include "tucano.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "tucano.selectorLabels" -}}
app.kubernetes.io/name: {{ include "tucano.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- /* The chart's own ServiceAccount when it makes one; otherwise the one named, or the
namespace's "default". */ -}}
{{- define "tucano.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "tucano.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{- /* No default repository: the upstream image runs SQLite and this server refuses to start
without PostgreSQL. */ -}}
{{- define "tucano.image" -}}
{{- $repo := required "image.repository is required: the image built from this repository's Dockerfile (the upstream image runs SQLite and cannot run this server)" .Values.image.repository -}}
{{- printf "%s:%s" $repo (.Values.image.tag | default .Chart.AppVersion) -}}
{{- end -}}

{{- /* Stable DNS for the StatefulSet; the ClusterIP service carries the traffic. */ -}}
{{- define "tucano.headlessName" -}}
{{- printf "%s-headless" (include "tucano.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- /* The settings the server cannot start without (src/server/postgres-mode.ts). The schema checks
their shape; these say what is missing. */ -}}
{{- define "tucano.installationId" -}}
{{- required "installation.id is required: TUCANO_INSTALLATION_ID, 1 to 64 letters, digits or hyphens, the same at every start" .Values.installation.id -}}
{{- end -}}

{{- define "tucano.databaseSecret" -}}
{{- required "database.existingSecret is required: a Secret you created with the installation's PostgreSQL URL (README.md, Secrets)" .Values.database.existingSecret -}}
{{- end -}}

{{- /* The container's port and the volumes' paths match the Dockerfile (TUCANO_PORT, TUCANO_DATA,
TUCANO_REVOCATIONS, VOLUME). */ -}}
{{- define "tucano.containerPort" -}}7337{{- end -}}
{{- define "tucano.statePath" -}}/state{{- end -}}
{{- define "tucano.revocationsPath" -}}/revocations{{- end -}}

{{- define "tucano.pvcName" -}}
{{- printf "%s-%s-0" .volume (include "tucano.fullname" .root) -}}
{{- end -}}
