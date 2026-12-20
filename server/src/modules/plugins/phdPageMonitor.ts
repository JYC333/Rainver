import {createHash} from 'node:crypto';
import {fetchSource} from '../sources/sourceFetch.js';
import {readerContentFromFetchedText} from '../sources/contentParsing.js';
import {publicEvidenceUrl} from '../sources/webOriginal.js';

// A fingerprint helps focus the scheduled evidence review.
// It is never proof of a deadline or of closure.
export async function officialPageFingerprint(pages:string[], admit:()=>Promise<void>) {
  const hash = createHash('sha256');
  for (const page of pages) {
    const response = await fetchSource(page,{
      timeoutMs:5000, maxDownloadBytes:2*1024*1024,
      beforeSend:async url=>{
        if (url.protocol !== 'https:' || !publicEvidenceUrl(url.href)) throw new Error('Invalid public page');
        await admit();
      },
    });
    if (!response.ok || response.status===206 || !response.finalUrl) throw new Error('Incomplete public page');
    const content = response.text ? readerContentFromFetchedText(response.text,response.contentType,response.finalUrl)?.plain_text
      : response.isPdf ? response.bytes : null;
    if (!content?.length || typeof content==='string' && !content.trim()) throw new Error('Unreadable public page');
    hash.update(response.finalUrl).update('\0').update(content).update('\0');
  }
  return hash.digest('hex');
}
