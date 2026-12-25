// Tests for Android side of src/files.ts + real Java 8 compilation/execution of SaveSinkRegistry.java.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { download, openSink } from '../src/files.ts'

test('openSink chunks large Android writes <= 64 KiB and makes duplicate close idempotent', async () => {
  const calls = []
  let closeCalls = 0
  let savedMime = ''
  const chunks = []
  globalThis.zpAndroid = {
    saveOpen: (_name, mime) => { savedMime = mime; return 1 },
    saveWrite: (_id, b64) => {
      const buf = Buffer.from(b64, 'base64')
      calls.push(buf.length)
      chunks.push(buf)
      return true
    },
    saveClose: (_id, ok) => { closeCalls++; return ok },
  }
  try {
    const payload = new Uint8Array(150_000)
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff
    const sink = await openSink('big.bin')
    assert.equal(savedMime, 'application/octet-stream')
    await sink.write(payload.buffer)
    await sink.close(true)
    await sink.close(true) // idempotent
    assert.equal(closeCalls, 1)
    assert.deepEqual(calls, [65_536, 65_536, 18_928])
    assert.deepEqual(Buffer.concat(chunks), Buffer.from(payload))
  } finally {
    delete globalThis.zpAndroid
  }
})

test('download trims MIME, cleans up on saveWrite failure without masking error, and handles empty blob', async () => {
  const events = []
  globalThis.zpAndroid = {
    saveOpen: (name, mime) => { events.push(['open', name, mime]); return 7 },
    saveWrite: () => false,
    saveClose: (id, ok) => { events.push(['close', id, ok]); return true },
  }
  try {
    await assert.rejects(
      download(new Blob([new Uint8Array([1, 2, 3])], { type: ' image/png ; charset=utf-8 ' }), 'pic.png'),
      /android saveWrite failed/,
    )
    assert.deepEqual(events, [
      ['open', 'pic.png', 'image/png'],
      ['close', 7, false],
    ])

    events.length = 0
    await download(new Blob([], { type: '   ' }), 'empty.bin')
    assert.deepEqual(events, [
      ['open', 'empty.bin', 'application/octet-stream'],
      ['close', 7, true],
    ])
  } finally {
    delete globalThis.zpAndroid
  }
})

function hasJavac() {
  try {
    execFileSync('javac', ['-version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

test('SaveSinkRegistry.java compiles with --release 8 and passes all cleanup/uniqueness checks', { skip: !hasJavac() && 'javac not available' }, () => {
  const work = mkdtempSync(join(tmpdir(), 'zp-sink-java-'))
  const srcJava = resolve('android/app/src/main/java/io/github/hienphuong99/zeroport/SaveSinkRegistry.java')
  const driverPath = join(work, 'Driver.java')
  writeFileSync(driverPath, `package io.github.hienphuong99.zeroport;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.file.Files;
import java.util.concurrent.atomic.AtomicInteger;

public class Driver {
  private static void check(boolean cond, String msg) {
    if (!cond) throw new AssertionError(msg);
  }
  public static void main(String[] args) throws Exception {
    SaveSinkRegistry reg = new SaveSinkRegistry();

    // 1. flush() throws -> closes stream, skips commit, deletes pending entry
    AtomicInteger closed = new AtomicInteger(), deleted = new AtomicInteger(), committed = new AtomicInteger();
    int id = reg.open("full.bin", "application/octet-stream", (n, m) -> new SaveSinkRegistry.Entry() {
      public OutputStream openStream() {
        return new OutputStream() {
          public void write(int b) {}
          public void flush() throws IOException { throw new IOException("ENOSPC"); }
          public void close() { closed.incrementAndGet(); }
        };
      }
      public boolean commit() { committed.incrementAndGet(); return true; }
      public void delete() { deleted.incrementAndGet(); }
    });
    check(id > 0 && reg.write(id, new byte[]{1,2,3}), "write ok");
    check(!reg.close(id, true), "flush error returns false");
    check(closed.get() >= 1 && committed.get() == 0 && deleted.get() == 1, "flush error cleans up");

    // 2. commit() returns false or throws -> deletes pending entry
    AtomicInteger d1 = new AtomicInteger(), d2 = new AtomicInteger();
    int c1 = reg.open("a.bin", "", (n, m) -> new SaveSinkRegistry.Entry() {
      public OutputStream openStream() { return new ByteArrayOutputStream(); }
      public boolean commit() { return false; }
      public void delete() { d1.incrementAndGet(); }
    });
    check(!reg.close(c1, true) && d1.get() == 1, "commit false deletes");
    int c2 = reg.open("b.bin", "", (n, m) -> new SaveSinkRegistry.Entry() {
      public OutputStream openStream() { return new ByteArrayOutputStream(); }
      public boolean commit() { throw new RuntimeException("db"); }
      public void delete() { d2.incrementAndGet(); }
    });
    check(!reg.close(c2, true) && d2.get() == 1, "commit throw deletes");

    // 3. close() throws on abort -> still deletes
    AtomicInteger d3 = new AtomicInteger();
    int a1 = reg.open("abort.bin", "", (n, m) -> new SaveSinkRegistry.Entry() {
      public OutputStream openStream() {
        return new OutputStream() {
          public void write(int b) {}
          public void close() throws IOException { throw new IOException("close boom"); }
        };
      }
      public boolean commit() { return true; }
      public void delete() { d3.incrementAndGet(); }
    });
    check(!reg.close(a1, false) && d3.get() == 1, "abort close throw deletes");

    // 4. openStream() null / throw -> deletes immediately
    AtomicInteger d4 = new AtomicInteger(), d5 = new AtomicInteger();
    check(reg.open("n.bin", "", (n, m) -> new SaveSinkRegistry.Entry() {
      public OutputStream openStream() { return null; }
      public boolean commit() { return true; }
      public void delete() { d4.incrementAndGet(); }
    }) == -1 && d4.get() == 1, "null stream deletes");
    check(reg.open("t.bin", "", (n, m) -> new SaveSinkRegistry.Entry() {
      public OutputStream openStream() throws IOException { throw new IOException("denied"); }
      public boolean commit() { return true; }
      public void delete() { d5.incrementAndGet(); }
    }) == -1 && d5.get() == 1, "throw stream deletes");

    // 5. abortAll() closes & deletes all active sinks
    AtomicInteger ac = new AtomicInteger(), ad = new AtomicInteger();
    for (int i = 0; i < 3; i++) {
      check(reg.open("p" + i + ".bin", "", (n, m) -> new SaveSinkRegistry.Entry() {
        public OutputStream openStream() {
          return new OutputStream() {
            public void write(int b) {}
            public void close() { ac.incrementAndGet(); }
          };
        }
        public boolean commit() { return true; }
        public void delete() { ad.incrementAndGet(); }
      }) > 0, "open pending");
    }
    reg.abortAll();
    check(reg.activeCount() == 0 && ac.get() == 3 && ad.get() == 3, "abortAll cleans all");

    // 6. createUniqueFile never overwrites
    File dir = Files.createTempDirectory("zp-uniq").toFile();
    try {
      File f0 = SaveSinkRegistry.createUniqueFile(dir, "photo.jpg");
      File f1 = SaveSinkRegistry.createUniqueFile(dir, "photo.jpg");
      File f2 = SaveSinkRegistry.createUniqueFile(dir, "photo.jpg");
      check(f0.getName().equals("photo.jpg") && f1.getName().equals("photo (1).jpg") && f2.getName().equals("photo (2).jpg"), "unique names");
    } finally {
      for (File f : dir.listFiles()) f.delete();
      dir.delete();
    }

    // 7. sanitizeName edge cases & UTF-8 byte limit (Vietnamese + emoji)
    check(SaveSinkRegistry.sanitizeName("").equals("file"), "empty");
    check(SaveSinkRegistry.sanitizeName("..").equals("file"), "dotdot");
    check(SaveSinkRegistry.sanitizeName("a/b:c.txt").equals("a_b_c.txt"), "bad chars");
    StringBuilder vn = new StringBuilder();
    for (int i = 0; i < 195; i++) vn.append('\\u1ec7');
    vn.append(".pdf");
    String vnOut = SaveSinkRegistry.sanitizeName(vn.toString());
    check(vnOut.endsWith(".pdf") && vnOut.getBytes(java.nio.charset.StandardCharsets.UTF_8).length <= 240, "vn utf8 cap");
    StringBuilder em = new StringBuilder();
    for (int i = 0; i < 100; i++) em.append("\\ud83d\\ude00");
    em.append(".mp4");
    String emOut = SaveSinkRegistry.sanitizeName(em.toString());
    check(emOut.endsWith(".mp4") && emOut.getBytes(java.nio.charset.StandardCharsets.UTF_8).length <= 240 && !Character.isHighSurrogate(emOut.charAt(emOut.length() - 5)), "emoji utf8 cap no split");

    System.out.println("JAVA8_SAVE_SINK_ALL_OK");
  }
}
`, 'utf8')
  try {
    execFileSync('javac', ['--release', '8', '-d', work, srcJava, driverPath], { stdio: 'pipe' })
    const out = execFileSync('java', ['-cp', work, 'io.github.hienphuong99.zeroport.Driver'], { encoding: 'utf8' })
    assert.match(out, /JAVA8_SAVE_SINK_ALL_OK/)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})
