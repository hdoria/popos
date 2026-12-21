import JSZip from 'jszip'

// Minimal DOCX with one Word paragraph per string.
export async function wordFile(paragraphs = ['Cláusula sobre o pangolim']): Promise<Buffer> {
  const zip = new JSZip()
  zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
  zip.file('_rels/.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
  const body = paragraphs.map((text) => {
    const escaped = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    return `<w:p><w:r><w:t>${escaped}</w:t></w:r></w:p>`
  }).join('')
  zip.file('word/document.xml', `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`)
  return zip.generateAsync({ type: 'nodebuffer' })
}

// Only change the ZIP directory. The local file header and the small document stay intact.
export async function wordArchive() {
  const data = await wordFile()
  const end = data.length - 22
  const directory = data.readUInt32LE(end + 16)
  return { data, entries: end + 10, firstSize: directory + 24 }
}

export async function oversizedWordFile(): Promise<Buffer> {
  const { data, firstSize } = await wordArchive()
  data.writeUInt32LE(300 * 1024 * 1024, firstSize)
  return data
}
