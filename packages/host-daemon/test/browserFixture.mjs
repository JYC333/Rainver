import { execFileSync } from 'node:child_process';
import { createServer } from 'node:https';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export async function browserFixture(dir) {
  const cert = join(dir, 'cert.pem'),
    key = join(dir, 'key.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-keyout',
      key,
      '-out',
      cert,
    ],
    { stdio: 'ignore' },
  );
  let slowStarted, finishSlow;
  const slowRequest = new Promise(resolve => { slowStarted = resolve; });
  const server = createServer({ cert: readFileSync(cert), key: readFileSync(key) }, (req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { location: 'https://other.test/' });
      res.end();
      return;
    }
    if (req.url === '/local-redirect' || req.url === '/submit' && req.method === 'POST') {
      res.writeHead(303, { location: '/receipt' });
      res.end();
      return;
    }
    if (req.url === '/slow') {
      slowStarted();
      finishSlow = () => {
        finishSlow = undefined;
        if (!res.writableEnded) res.writeHead(200, { 'Content-Type': 'text/html' }).end('<h1>Slow page</h1>');
      };
      return;
    }
    if (req.url === '/worker.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript' });
      res.end("self.addEventListener('activate', event => event.waitUntil(clients.claim()))");
      return;
    }
    if (req.url === '/fetching-worker.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript' });
      res.end(`self.addEventListener('install', () => skipWaiting());
        self.addEventListener('activate', event => event.waitUntil(clients.claim()));
        self.addEventListener('fetch', event => event.respondWith(fetch(event.request)));`);
      return;
    }
    if (req.url === '/missing') {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    if (req.url === '/receipt') return res.end('<h1>Form receipt</h1>');
    if (req.url === '/frame') return res.end('<h1>Outer</h1><iframe srcdoc="private frame"></iframe>');
    if (req.url === '/work/editor') return res.end(`<title>Selected non-root page</title>
      <h1>Editor</h1>
      <button onclick="history.pushState({}, '', '/work/pushed')">Push state</button>
      <button onclick="history.replaceState({}, '', '/work/replaced')">Replace state</button>
      <button onclick="history.pushState({}, '', '/#/x')">Hash state</button>
      <style>@keyframes drift { to { transform: translateX(9px) } }</style>
      <button onclick="this.dataset.clicks = 1 + +(this.dataset.clicks || 0)">Moving</button>
      <form method="post" action="/submit"><input aria-label="Entry" name="entry"><button>Submit ordinary form</button></form>
      <form method="post" action="/submit" onsubmit="event.preventDefault()"><button>Prevented submission</button></form>
      <form method="post" action="/submit"><textarea aria-label="Form textarea" name="entry"></textarea></form>
      <a href="/local-redirect">Local redirect</a>`);
    res.end(
      '<h1>Rainver Fixture</h1><input type=password value=hidden><div contenteditable=true aria-label=Draft>body</div><a href="https://other.test">outside</a><a href="#">Placeholder</a><a href="/next">Next</a><a href="/redirect">Redirect</a><a download href="/export">Download</a>',
    );
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return {
    cert, origin: 'https://127.0.0.1:' + server.address().port, slowRequest,
    finishSlow: () => finishSlow?.(),
    close: () => { finishSlow?.(); server.close(); },
  };
}
