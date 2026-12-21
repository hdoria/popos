// The Helm chart (charts/tucano) against the server it deploys: the image's paths, port, user and
// health check (Dockerfile), the settings Compose passes (docker-compose.yml) and the ones the server
// reads (src/server/postgres-mode.ts). Rendering itself needs helm: charts/tucano/test/render.sh, in CI.
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { INSTALLATION_ID } from '../src/core/postgres/revocations'

const root = join(import.meta.dirname, '..')
const chart = join(root, 'charts', 'tucano')
const read = (...p: string[]): string => readFileSync(join(...p), 'utf8')
const dockerfile = read(root, 'Dockerfile')
const statefulset = read(chart, 'templates', 'statefulset.yaml')
const configmap = read(chart, 'templates', 'configmap.yaml')
const helpers = read(chart, 'templates', '_helpers.tpl')
const values = parse(read(chart, 'values.yaml')) as Record<string, any>
const schema = JSON.parse(read(chart, 'values.schema.json')) as Record<string, any>

// What the image sets with ENV (one instruction, continued lines).
function imageEnv(): Record<string, string> {
  const block = dockerfile.match(/^ENV ((?:.*\\\n)*.*)$/m)?.[1] ?? ''
  return Object.fromEntries([...block.matchAll(/([A-Z_]+)=(\S+)/g)].map((m) => [m[1], m[2]]))
}
const helper = (name: string): string => helpers.match(new RegExp(`define "${name}" -}}(.*?){{- end`))?.[1] ?? ''

// Every variable the chart hands the server: the ConfigMap's fixed keys, its optional ones, the
// Secret-backed env, and the keys `config` may hold.
function chartEnv(): Set<string> {
  const names = [...configmap.matchAll(/^ {2}([A-Z_]+):/gm), ...statefulset.matchAll(/- name: ([A-Z_]+)$/gm)]
    .map((m) => m[1] ?? '')
  return new Set([...names, ...Object.keys(schema.properties.config.properties)])
}

describe('the chart against the server image', () => {
  it('mounts the volumes where the image keeps its data and registry', () => {
    const env = imageEnv()
    expect(env['TUCANO_DATA']).toBe(helper('tucano.statePath'))
    expect(env['TUCANO_REVOCATIONS']).toBe(helper('tucano.revocationsPath'))
    expect(dockerfile).toContain(`VOLUME ["${helper('tucano.statePath')}", "${helper('tucano.revocationsPath')}"]`)
    expect(statefulset).toContain('mountPath: {{ include "tucano.statePath" . }}')
    expect(statefulset).toContain('mountPath: {{ include "tucano.revocationsPath" . }}')
  })

  it('listens on the image port and runs as the image user', () => {
    expect(imageEnv()['TUCANO_PORT']).toBe(helper('tucano.containerPort'))
    expect(dockerfile).toContain(`EXPOSE ${helper('tucano.containerPort')}`)
    const uid = dockerfile.match(/useradd -u (\d+)/)?.[1]
    expect(values.podSecurityContext.runAsUser).toBe(Number(uid))
    expect(values.podSecurityContext.fsGroup).toBe(Number(uid))
  })

  it('reads readiness the way the image health check does', () => {
    expect(dockerfile).toMatch(/HEALTHCHECK .*\/readyz',\{method:'HEAD'\}.*r\.status===204/)
    expect(statefulset).toMatch(/readinessProbe:[\s\S]*?exec:[\s\S]*?\/readyz',\{method:'HEAD'\}[\s\S]*?r\.status===204/)
    // /readyz answers only from loopback: an HTTP probe from the kubelet would get 404.
    expect(statefulset).not.toMatch(/httpGet:/)
  })
})

describe('the chart against the server settings', () => {
  it('passes every setting Compose passes', () => {
    const compose = parse(read(root, 'docker-compose.yml')) as { services: { tucano: { environment: Record<string, string> } } }
    const env = chartEnv()
    for (const name of Object.keys(compose.services.tucano.environment)) expect(env, name).toContain(name)
  })

  it('passes every PostgreSQL setting the server reads, and never a token', () => {
    const mode = read(root, 'src', 'server', 'postgres-mode.ts')
    const settings = JSON.parse((mode.match(/POSTGRES_SETTINGS = (\[[^\]]*\])/)?.[1] ?? '').replace(/'/g, '"')) as string[]
    const env = chartEnv()
    for (const name of ['TUCANO_DATABASE_URL', ...settings]) expect(env, name).toContain(name)
    expect(env).not.toContain('TUCANO_TOKEN')
  })

  it('keeps the database URLs and the OpenAI key in Secrets, never in config', () => {
    const allowed = Object.keys(schema.properties.config.properties)
    for (const secret of ['TUCANO_DATABASE_URL', 'TUCANO_DATABASE_MIGRATION_URL', 'TUCANO_OPENAI_API_KEY', 'TUCANO_TOKEN']) {
      expect(allowed).not.toContain(secret)
      expect(configmap).not.toContain(secret)
    }
    expect(schema.properties.config.additionalProperties).toBe(false)
    expect(statefulset).toMatch(/- name: TUCANO_DATABASE_URL\s+valueFrom:\s+secretKeyRef:/)
    expect(statefulset).toMatch(/- name: TUCANO_DATABASE_MIGRATION_URL\s+valueFrom:\s+secretKeyRef:/)
    expect(statefulset).toMatch(/- name: TUCANO_OPENAI_API_KEY\s+valueFrom:\s+secretKeyRef:/)
    expect(readdirSync(join(chart, 'templates')).some((f) => /secret/i.test(f))).toBe(false)
  })

  it('takes installation ids as the server does', () => {
    const pattern = new RegExp(schema.properties.installation.properties.id.pattern)
    for (const id of ['acme-1', 'A', 'a'.repeat(64)]) expect([pattern.test(id), INSTALLATION_ID.test(id)]).toEqual([true, true])
    for (const id of ['acme_1', 'a'.repeat(65), 'acme 1', 'acme.1']) expect([pattern.test(id), INSTALLATION_ID.test(id)]).toEqual([false, false])
  })

  it('runs one replica at most', () => {
    expect(values.replicaCount).toBe(1)
    expect(schema.properties.replicaCount.maximum).toBe(1)
  })

  it('keeps every default inside the schema it ships', () => {
    const allowed = (o: Record<string, any>): string[] => Object.keys(o.properties ?? {})
    expect(Object.keys(values).filter((k) => !allowed(schema).includes(k))).toEqual([])
    for (const [k, v] of Object.entries(values)) {
      const s = schema.properties[k]
      if (s?.additionalProperties === false && v && typeof v === 'object' && !Array.isArray(v)) expect(Object.keys(v).filter((x) => !allowed(s).includes(x)), k).toEqual([])
    }
  })
})
