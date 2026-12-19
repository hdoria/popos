// About: the name this server goes by, its version, where to get help and its documents, and the
// project the product builds on, with its license. Every line comes from the brand
// (src/renderer/src/brand.ts): nothing here names a product of its own.
import type { ReactNode } from 'react'
import { L } from '../../../shared/lang'
import { LEGAL_DOCS, type LegalDoc } from '../../../shared/brand'
import { useBrand } from '../brand'
import { useUpdate } from './Update'

const docLabel = (doc: LegalDoc): string => ({ terms: L('ui.about.terms'), privacy: L('ui.about.privacy'), vendors: L('ui.about.vendors') })[doc]

export function About(): ReactNode {
  const b = useBrand()
  const version = useUpdate()?.version
  const docs = LEGAL_DOCS.filter((doc) => b.legal[doc])
  const { basedOn } = b.product
  return (
    <div className="about">
      <p>
        <strong>{b.name}</strong>
        {version ? <span className="muted"> · {L('ui.about.version', { version })}</span> : null}
      </p>
      {(b.support.url || b.support.email) && (
        <p className="row">
          <span className="muted">{L('ui.about.support')}</span>
          {b.support.url && (
            <a className="link" href={b.support.url} target="_blank" rel="noreferrer noopener">
              {new URL(b.support.url).host}
            </a>
          )}
          {b.support.email && (
            <a className="link" href={`mailto:${b.support.email}`}>
              {b.support.email}
            </a>
          )}
        </p>
      )}
      {docs.length > 0 && (
        <p className="row">
          {docs.map((doc) => (
            <a key={doc} className="link" href={b.legal[doc]} target="_blank" rel="noreferrer noopener">
              {docLabel(doc)}
            </a>
          ))}
        </p>
      )}
      <p className="hint">
        {L('ui.about.basedOn', { product: b.name, name: basedOn.name, license: basedOn.license })}{' '}
        <a className="link" href={basedOn.url} target="_blank" rel="noreferrer noopener">
          {L('ui.about.sourceCode')}
        </a>
      </p>
    </div>
  )
}
