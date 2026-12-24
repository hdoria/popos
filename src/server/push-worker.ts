// /sw.js, the page's service worker (docs/postgres-push.md): what the browser
// wakes when a notice arrives with the app closed. It shows the notice and, on
// a touch, opens its conversation. It answers no request of the page, so it
// never stands between the app and the server.
import type { IncomingMessage, ServerResponse } from "node:http";

import { BASE_HEADERS } from "./guard";

export const PUSH_WORKER_PATH = "/sw.js";

export const PUSH_WORKER = `'use strict'
const home = new URL('./', self.location.href)
const text = (value) => (typeof value === 'string' ? value : '')
self.addEventListener('install', () => { self.skipWaiting() })
self.addEventListener('activate', (event) => { event.waitUntil(self.clients.claim()) })
self.addEventListener('push', (event) => {
  let note = {}
  try {
    note = event.data.json() || {}
  } catch {}
  // Every push has to show something, or the browser takes the permission back.
  event.waitUntil(self.registration.showNotification(text(note.title) || home.hostname, {
    body: text(note.body),
    tag: text(note.tag),
    renotify: note.again === true && text(note.tag) !== '',
    icon: new URL('./brand/icon.png', home).href,
    data: { conversationId: text(note.conversationId), threadId: text(note.threadId) }
  }))
})
const address = ({ conversationId, threadId }) =>
  conversationId ? '#/c/' + encodeURIComponent(conversationId) + (threadId ? '/t/' + encodeURIComponent(threadId) : '') : ''
const open = async (data) => {
  const pages = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  const page = pages.find((one) => new URL(one.url).pathname === home.pathname)
  if (page) {
    page.postMessage({ openPush: data })
    if (await page.focus().then(() => true, () => false)) return
  }
  await self.clients.openWindow(new URL('./' + address(data), home).href)
}
self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  event.waitUntil(open(event.notification.data || {}))
})
`;

// Asked by the browser itself, now and then, to see whether it changed: it says
// nothing of the installation, so it needs no sign-in.
export function servePushWorker(
  req: IncomingMessage,
  res: ServerResponse,
  path: string
): boolean {
  if (
    path !== PUSH_WORKER_PATH ||
    (req.method !== "GET" && req.method !== "HEAD")
  ) {
    return false;
  }
  res
    .writeHead(200, {
      ...BASE_HEADERS,
      "cache-control": "no-cache",
      "content-type": "text/javascript; charset=utf-8",
    })
    .end(req.method === "HEAD" ? undefined : PUSH_WORKER);
  return true;
}
