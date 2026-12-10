// Preloaded (`node --import`) into a real stdio server: once the server logs that it is ready,
// stdin is destroyed with a read error, as a Windows pipe does when the client is gone.
const write = process.stderr.write.bind(process.stderr);
let done = false;
process.stderr.write = (chunk, ...rest) => {
  const result = write(chunk, ...rest);
  if (!done && String(chunk).includes('stdio server ready')) {
    done = true;
    setTimeout(() => {
      process.stdin.destroy(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
    }, 100);
  }
  return result;
};
