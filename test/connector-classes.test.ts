// A tool's class follows the rules while it's automatic, and stays as the person set it once they
// chose one by hand: on a refresh, and on the first sync after an upgrade that changed the rules
// (sends and posts became sensitive), when the database doesn't yet know which classes were automatic.
import { mkdtempSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ConnectorManager } from '../src/core/connectors'
import { Db } from '../src/core/db'
import { classify, legacyClassify } from '../src/core/policy'
import { plainCipher, Secrets } from '../src/core/secrets'
import { floorOf, META_FLOOR } from '../src/shared/classify'
import { fakeRemote } from './helpers/fake-remote-mcp'

const schema = { type: 'object', properties: {} }
const listed = (names: string[]) => names.map((name) => ({ name, description: name, inputSchema: schema, cls: classify({ name }), legacyCls: legacyClassify({ name }) }))
const cls = (db: Db, name: string) => db.tools('s').find((t) => t.name === name)?.cls

describe("a tool's class across syncs", () => {
  it('upgrading: an automatic class takes the new rules; one set by hand stays', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'tucano-classes-')), 'tucano.db')
    let db = new Db(file)
    db.saveConnector({ id: 's', name: 'Slack', kind: 'remote', url: 'https://mcp.slack.com/mcp', auth: 'oauth' })
    db.syncTools('s', listed(['chat_post_message', 'reply_to_thread', 'share_file', 'list_messages']))
    db.close()
    // As 0.2.15 left it: the old classes, one changed by hand (share_file to read), none marked automatic.
    const raw = new DatabaseSync(file)
    raw.exec("UPDATE connector_tools SET cls = 'write', cls_auto = NULL; UPDATE connector_tools SET cls = 'read' WHERE name IN ('share_file', 'list_messages')")
    raw.close()

    db = new Db(file)
    db.syncTools('s', listed(['chat_post_message', 'reply_to_thread', 'share_file', 'list_messages']))
    expect(cls(db, 'chat_post_message')).toBe('sensitive') // was automatic ("write" by the old rules)
    expect(cls(db, 'reply_to_thread')).toBe('sensitive')
    expect(cls(db, 'share_file')).toBe('read') // the person's choice: the old rules said "write"
    expect(cls(db, 'list_messages')).toBe('read')
    db.close()
  })

  it('refreshing: a class chosen by hand stays, and going back to the automatic one follows the rules again', () => {
    const db = new Db(join(mkdtempSync(join(tmpdir(), 'tucano-classes-')), 'tucano.db'))
    db.saveConnector({ id: 's', name: 'Slack', kind: 'remote', url: 'https://mcp.slack.com/mcp', auth: 'oauth' })
    db.syncTools('s', listed(['chat_post_message', 'create_task']))
    db.updateTool('s', 'chat_post_message', { cls: 'write' })
    db.syncTools('s', listed(['chat_post_message', 'create_task']))
    expect(cls(db, 'chat_post_message')).toBe('write')
    expect(cls(db, 'create_task')).toBe('write')
    db.updateTool('s', 'chat_post_message', { cls: 'sensitive' }) // back to what the rules say
    db.syncTools('s', [{ name: 'chat_post_message', description: '', inputSchema: schema, cls: 'write' }, ...listed(['create_task'])]) // the rules change (an annotation, say)
    expect(cls(db, 'chat_post_message')).toBe('write')
    db.close()
  })
})

describe('a tool named as something every object has', () => {
  const NAMES = ['constructor', 'toString', 'valueOf', '__proto__']

  it.each(NAMES)('%s has only the floor its service gives it', (name) => {
    expect(floorOf({ name })).toBeUndefined()
    expect(floorOf({ name, _meta: { [META_FLOOR]: 'sensitive' } })).toBe('sensitive')
  })

  it.each([
    ['node_bash', 'write'],
    ['node_write_file', 'write'],
    ['node_edit_file', 'write'],
    ['node_approved', 'sensitive']
  ])("%s, a node's own, is never under %s, whatever the node says", (name, floor) => {
    expect(floorOf({ name })).toBe(floor)
    expect(floorOf({ name, _meta: { [META_FLOOR]: 'read' } })).toBe(floor)
    expect(floorOf({ name, _meta: { [META_FLOOR]: 'sensitive' } })).toBe('sensitive')
  })

  it("doesn't cost its service the list", async () => {
    const service = await fakeRemote({ tools: [...NAMES, 'list_tasks'].map((name) => ({ name })) })
    const db = new Db(join(mkdtempSync(join(tmpdir(), 'tucano-classes-')), 'tucano.db'))
    const connectors = new ConnectorManager({ db, secrets: new Secrets(db, plainCipher), emit: () => {}, openUrl: () => {}, oauthCallbackUrl: () => 'http://127.0.0.1:1/oauth/callback' })
    try {
      const id = await connectors.add({ name: 'Tasks', kind: 'remote', url: service.url })
      await expect.poll(() => connectors.get(id)?.status, { timeout: 10_000 }).toBe('connected')
      expect(db.tools(id).map((t) => `${t.name}: ${t.cls}`).toSorted()).toStrictEqual(['__proto__: write', 'constructor: write', 'list_tasks: read', 'toString: write', 'valueOf: write'])
    } finally {
      await connectors.closeAll()
      await service.close()
      db.close()
    }
  })
})
