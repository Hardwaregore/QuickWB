#!/usr/bin/env node
// A door in front of a throwaway server, for tests of what happens offline: passes every byte on, until it is closed.
//
//   node Tools/server/gate.mjs http://127.0.0.1:PORT/
//
// Prints {"url":"http://127.0.0.1:P/","control":"http://127.0.0.1:C/","pid":N}. GET <control>close ends every connection and
// refuses new ones, GET <control>open lets them in again. Ends with the process that started it.
import http from 'node:http';
import net from 'node:net';

const target = new URL(process.argv[2]);
if (target.hostname !== '127.0.0.1') throw new Error('only for a server of this computer');
const sockets = new Set();
const door = net.createServer((from) => {
  const to = net.connect(Number(target.port), target.hostname);
  for (const [a, b] of [[from, to], [to, from]]) {
    sockets.add(a);
    a.pipe(b);
    a.on('error', () => b.destroy());
    a.on('close', () => {
      sockets.delete(a);
      b.destroy();
    });
  }
});
let port = 0;
const open = () => new Promise((done, fail) => (door.listening ? done() : door.once('error', fail).listen(port, '127.0.0.1', done)));
const close = () => new Promise((done) => {
  if (!door.listening) return done();
  door.close(() => done());
  for (const s of sockets) s.destroy();
});

const control = http.createServer(async (req, res) => {
  if (req.url === '/open') await open();
  else if (req.url === '/close') await close();
  else res.statusCode = 404;
  res.end();
});
await open();
port = door.address().port;
control.listen(0, '127.0.0.1', () => {
  console.log(JSON.stringify({ url: `http://127.0.0.1:${port}/`, control: `http://127.0.0.1:${control.address().port}/`, pid: process.pid }));
});
const parent = process.ppid;
setInterval(() => {
  if (process.ppid !== parent) process.exit(0);
}, 1000);
