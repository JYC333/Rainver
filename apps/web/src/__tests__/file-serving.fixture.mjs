// Synthetic files, and how the server sends them: in parts, by the rules its own tests check.
export const webm = Buffer.from('GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQRChYECGFOAZwEAAAAAAAJYEU2bdLlNu4tTq4QVSalmU6yBbk27i1OrhBZUrmtTrIGTTbuLU6uEH0O2dVOsgcFNu4xTq4QcU7trU6yCAkbsrgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmoCrXsYMPQkBEiYRDyFR7TYCGQ2hyb21lV0GGQ2hyb21lFlSua6mup9eBAXPFh2rfA/Pq5T+DgQFV7oEBhoVWX1ZQOOCKsIFAuoEwU8CBAR9DtnUBAAAAAAABeeeBAKDfobCBAAAA0AIAnQEqQAAwAAcHCIWFiJmEiCWCAnTyZro0eb8Wd8D+5AFKvV5lVhhMDsB1oaqmqO6BAaWjsAIAnQEqQAAwAAqHCIWFiJmEiDgCAAaOT8zHm/FYAP7rrgCgwKGfgQBkABECABwRPAAYABpP9AwAFPqqqID+3hEooo5aEHWhmaaX7oEBpZLRAQAqEcAAGAAYWC/0AAiMAAD7gQCgwaGggQDIADECABwQ9AAYDNDJozuUcAeoqqng/t4ScGW2wQB1oZmml+6BAaWS0QEAKhHAABgAGFgv9AAIjAAA+4FkoMOhooEBLAARAgAcENwAGAAaT/QMABT6qqiA/teVhN2HeE3YGAB1oZmml+6BAaWS0QEAKhHAABgAGFgv9AAIjAAA+4HIoMmhp4EBkAAxAgAcELQAGAAeV/QMAD0JuPBEAP7Ltwm7Dv+R2EN2F8dQAHWhmaaX7oEBpZLRAQAqEcAAGAAYWC/0AAiMAAD7ggEsHFO7a427i7OBALeG94EB8YHB', 'base64')
/** A cover as the server draws it from a page with a title bar and a block. */
export const cover = Buffer.from('UklGRigEAABXRUJQVlA4WAoAAAAgAAAAPwEAqgEASUNDUMgBAAAAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADZWUDggOgIAAJAuAJ0BKkABqwE+bTabSKQjoqEkN4iAgA2JaW7hdrENrAABz9qucaJT7Vc40Sn2q5xolPtVzjRKfarnGiU+1XGwmh0FR1tZuuboAMHgxERV1qX1lKbu3wtgfP6W+yldal9ZSo62s3XN0AGDwYiIpMueFhRVUxNS6Ugxhml32ji1uXQr7ukartW+8f0jVdq33j+kZ+hIVLnypq3ONEp9qLJ/2LXHhYUT4aWbFmFfK2/PXIaWd8jgZLssvHhtLRKfaiyf9i1x85E+Glne5WxPhdkxmGlnfKJeCL4EeD+U+1XONDzLbkcDZDi9pZ3yg7r/muUciCi8CifAjvYIJ79ycCifDSu8vHbsvHhtLRKfaiyf9i1x85E+Glne5WxPhdkxmGlnfKJeCL4EeD+U+1XONDzLbkcDZDi9pZ3yg7r/muUciCi8CifAjvYIJ79ycCifDSu8vHbvRGbartW+8f0jVdq33j+kartW+tuvAonw0s75RPhpZ3yifDSzvlE8wAD+/9GgAAARef/sUCbvsjMJqa2FQQld+YcOlpmrCzDl2DSQVoFHmz9p1Op0o7j975MQPFoS3DeqsINYy0iyDTIo2qzSI8b+YmL+1w/j/VA8s2vS7xzioqKioqKioqKJR0KTIR/hEgnGxwADz8QvSv5+txOEvBrNT23m0c3Gnm4083Gnm4083GnQqbBk13qFLAzGDHwA7mVgXTyThVIj+BbuVTCqRH8C3cqmFUiP4Fu5VMLl2RwK3oAAAAAAAA==', 'base64')
/** A tone, as WAV. */
export function wav(seconds = 1) {
  const rate = 8000, size = rate * 2 * seconds, out = Buffer.alloc(44 + size)
  out.write('RIFF', 0); out.writeUInt32LE(36 + size, 4); out.write('WAVEfmt ', 8); out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22)
  out.writeUInt32LE(rate, 24); out.writeUInt32LE(rate * 2, 28); out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34); out.write('data', 36); out.writeUInt32LE(size, 40)
  for (let i = 0; i < rate * seconds; i++) out.writeInt16LE(Math.round(8000 * Math.sin(i / 3)), 44 + i * 2)
  return out
}

/**
 * A PDF of `pages` pages in a page tree with `perNode` pages in a node, each with its own picture that cannot be compressed, so
 * that it has at least `megabytes`. `flat` puts all pages under the root.
 */
export function bigPdf({ pages = 600, megabytes = 120, perNode = 20, flat = false } = {}) {
  const side = Math.ceil(Math.sqrt(megabytes * 1024 * 1024 / pages / 3)), noise = Buffer.alloc(side * side * 3)
  for (let i = 0, seed = 1; i < noise.length; i++) { seed = seed * 48271 % 2147483647; noise[i] = seed & 255 }
  const nodes = flat ? 0 : Math.ceil(pages / perNode), base = 4 + nodes, parts = [], offsets = []
  let at = 0
  const push = data => { const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data, 'latin1'); parts.push(bytes); at += bytes.length }
  const object = (number, ...body) => { offsets[number] = at; push(`${number} 0 obj\n`); body.forEach(push); push('\nendobj\n') }
  const page = index => `${base + index * 3} 0 R`, all = Array.from({ length: pages }, (_, index) => index)
  push('%PDF-1.7\n')
  object(1, '<< /Type /Catalog /Pages 2 0 R >>')
  object(2, `<< /Type /Pages /Count ${pages} /Kids [${flat ? all.map(page).join(' ') : Array.from({ length: nodes }, (_, node) => `${4 + node} 0 R`).join(' ')}] >>`)
  object(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  for (let node = 0; node < nodes; node++) {
    const kids = all.slice(node * perNode, (node + 1) * perNode)
    object(4 + node, `<< /Type /Pages /Parent 2 0 R /Count ${kids.length} /Kids [${kids.map(page).join(' ')}] >>`)
  }
  for (const index of all) {
    const number = base + index * 3, text = `q 300 0 0 300 150 150 cm /I Do Q BT /F 30 Tf 60 740 Td (Page ${index + 1} of a large file) Tj ET 0.1 0.2 0.3 rg 60 560 400 120 re f`
    object(number, `<< /Type /Page /Parent ${flat ? 2 : 4 + Math.floor(index / perNode)} 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F 3 0 R >> /XObject << /I ${number + 2} 0 R >> >> /Contents ${number + 1} 0 R >>`)
    object(number + 1, `<< /Length ${text.length} >>\nstream\n${text}\nendstream`)
    object(number + 2, `<< /Type /XObject /Subtype /Image /Width ${side} /Height ${side} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${noise.length} >>\nstream\n`, noise, '\nendstream')
  }
  const xref = at, count = offsets.length
  push(`xref\n0 ${count}\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`)
  return Buffer.concat(parts)
}

/** One answer of a content route. `stored` is how much of an upload has arrived; `sent` hears of every part that leaves. */
export function serveBytes(route, bytes, { type = 'application/pdf', inline = true, etag = '"v1"', stored = bytes.length, sent = () => {} } = {}) {
  const request = route.request(), range = /^bytes=(\d+)-(\d*)$/.exec(request.headers().range ?? '')
  const start = range ? Number(range[1]) : 0, end = range?.[2] ? Math.min(Number(range[2]) + 1, bytes.length) : bytes.length
  const headers = { 'accept-ranges': 'bytes', etag, 'content-type': type, 'x-content-type-options': 'nosniff', 'content-security-policy': "sandbox; default-src 'none'",
    'content-disposition': `${inline ? 'inline' : 'attachment'}; filename="synthetic"` }
  if (start >= bytes.length) return route.fulfill({ status: 416, headers: { ...headers, 'content-range': `bytes */${bytes.length}` } })
  if (end > stored) return route.fulfill({ status: 409, json: { detail: 'These bytes have not arrived yet', code: 'file_bytes_not_received', received_bytes: stored } })
  const head = request.method() === 'HEAD'
  if (!head) sent(end - start, start)
  return route.fulfill({ status: range ? 206 : 200, headers: { ...headers, ...(range ? { 'content-range': `bytes ${start}-${end - 1}/${bytes.length}` } : {}) }, ...(head ? {} : { body: bytes.subarray(start, end) }) })
}
