package io.github.hienphuong99.zeroport;

import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class SaveSinkRegistryTest {
    @Rule
    public TemporaryFolder tmp = new TemporaryFolder();

    @Test
    public void closeDeletesTargetWhenFlushThrows() {
        SaveSinkRegistry reg = new SaveSinkRegistry();
        final AtomicInteger closed = new AtomicInteger();
        final AtomicInteger deleted = new AtomicInteger();
        final AtomicInteger committed = new AtomicInteger();

        int id = reg.open("full.bin", "application/octet-stream", (name, mime) -> new SaveSinkRegistry.Entry() {
            @Override
            public OutputStream openStream() {
                return new OutputStream() {
                    @Override public void write(int b) {}
                    @Override public void flush() throws IOException { throw new IOException("ENOSPC"); }
                    @Override public void close() { closed.incrementAndGet(); }
                };
            }
            @Override public boolean commit() { committed.incrementAndGet(); return true; }
            @Override public void delete() { deleted.incrementAndGet(); }
        });

        assertTrue(id > 0);
        assertTrue(reg.write(id, new byte[]{1, 2, 3}));
        assertFalse(reg.close(id, true));
        assertTrue(closed.get() >= 1);
        assertEquals(0, committed.get());
        assertEquals(1, deleted.get());
        assertEquals(0, reg.activeCount());
    }

    @Test
    public void closeDeletesTargetWhenCommitFailsOrThrows() {
        SaveSinkRegistry reg = new SaveSinkRegistry();
        final AtomicInteger deleted1 = new AtomicInteger();
        int id1 = reg.open("a.bin", "", (name, mime) -> new SaveSinkRegistry.Entry() {
            @Override public OutputStream openStream() { return new ByteArrayOutputStream(); }
            @Override public boolean commit() { return false; }
            @Override public void delete() { deleted1.incrementAndGet(); }
        });
        assertFalse(reg.close(id1, true));
        assertEquals(1, deleted1.get());

        final AtomicInteger deleted2 = new AtomicInteger();
        int id2 = reg.open("b.bin", "", (name, mime) -> new SaveSinkRegistry.Entry() {
            @Override public OutputStream openStream() { return new ByteArrayOutputStream(); }
            @Override public boolean commit() { throw new RuntimeException("db error"); }
            @Override public void delete() { deleted2.incrementAndGet(); }
        });
        assertFalse(reg.close(id2, true));
        assertEquals(1, deleted2.get());
    }

    @Test
    public void closeDeletesTargetEvenWhenCloseThrowsOnAbort() {
        SaveSinkRegistry reg = new SaveSinkRegistry();
        final AtomicInteger deleted = new AtomicInteger();
        int id = reg.open("abort.bin", "application/octet-stream", (name, mime) -> new SaveSinkRegistry.Entry() {
            @Override
            public OutputStream openStream() {
                return new OutputStream() {
                    @Override public void write(int b) {}
                    @Override public void close() throws IOException { throw new IOException("close boom"); }
                };
            }
            @Override public boolean commit() { return true; }
            @Override public void delete() { deleted.incrementAndGet(); }
        });
        assertFalse(reg.close(id, false));
        assertEquals(1, deleted.get());
    }

    @Test
    public void openDeletesTargetWhenOpenStreamThrowsOrReturnsNull() {
        SaveSinkRegistry reg = new SaveSinkRegistry();
        final AtomicInteger deleted1 = new AtomicInteger();
        int id1 = reg.open("null.bin", "", (name, mime) -> new SaveSinkRegistry.Entry() {
            @Override public OutputStream openStream() { return null; }
            @Override public boolean commit() { return true; }
            @Override public void delete() { deleted1.incrementAndGet(); }
        });
        assertEquals(-1, id1);
        assertEquals(1, deleted1.get());

        final AtomicInteger deleted2 = new AtomicInteger();
        int id2 = reg.open("throw.bin", "", (name, mime) -> new SaveSinkRegistry.Entry() {
            @Override public OutputStream openStream() throws IOException { throw new IOException("denied"); }
            @Override public boolean commit() { return true; }
            @Override public void delete() { deleted2.incrementAndGet(); }
        });
        assertEquals(-1, id2);
        assertEquals(1, deleted2.get());
        assertEquals(0, reg.activeCount());
    }

    @Test
    public void abortAllClosesAndDeletesEveryPendingSink() {
        SaveSinkRegistry reg = new SaveSinkRegistry();
        final AtomicInteger closed = new AtomicInteger();
        final AtomicInteger deleted = new AtomicInteger();
        for (int i = 0; i < 3; i++) {
            int id = reg.open("p" + i + ".bin", "", (name, mime) -> new SaveSinkRegistry.Entry() {
                @Override
                public OutputStream openStream() {
                    return new OutputStream() {
                        @Override public void write(int b) {}
                        @Override public void close() { closed.incrementAndGet(); }
                    };
                }
                @Override public boolean commit() { return true; }
                @Override public void delete() { deleted.incrementAndGet(); }
            });
            assertTrue(id > 0);
        }
        assertEquals(3, reg.activeCount());
        reg.abortAll();
        assertEquals(0, reg.activeCount());
        assertEquals(3, closed.get());
        assertEquals(3, deleted.get());
    }

    @Test
    public void createUniqueFileNeverOverwritesExisting() throws IOException {
        File dir = tmp.newFolder("dl");
        File f0 = SaveSinkRegistry.createUniqueFile(dir, "photo.jpg");
        File f1 = SaveSinkRegistry.createUniqueFile(dir, "photo.jpg");
        File f2 = SaveSinkRegistry.createUniqueFile(dir, "photo.jpg");
        assertEquals("photo.jpg", f0.getName());
        assertEquals("photo (1).jpg", f1.getName());
        assertEquals("photo (2).jpg", f2.getName());
        assertTrue(f0.isFile() && f1.isFile() && f2.isFile());
    }

    @Test
    public void sanitizeNameHandlesEdgeCasesAndUtf8ByteLimit() {
        assertEquals("file", SaveSinkRegistry.sanitizeName(""));
        assertEquals("file", SaveSinkRegistry.sanitizeName(".."));
        assertEquals("file", SaveSinkRegistry.sanitizeName("."));
        assertEquals("a_b_c.txt", SaveSinkRegistry.sanitizeName("a/b:c.txt"));

        // 195 Vietnamese 'ệ' (3 UTF-8 bytes each) + ".pdf" = 589 bytes -> must fit within 240 UTF-8 bytes.
        StringBuilder vn = new StringBuilder();
        for (int i = 0; i < 195; i++) vn.append('ệ');
        vn.append(".pdf");
        String vnOut = SaveSinkRegistry.sanitizeName(vn.toString());
        assertTrue(vnOut.endsWith(".pdf"));
        assertTrue(vnOut.getBytes(StandardCharsets.UTF_8).length <= 240);

        // Long emoji name must never split a UTF-16 surrogate pair.
        StringBuilder em = new StringBuilder();
        for (int i = 0; i < 100; i++) em.append("😀");
        em.append(".mp4");
        String emOut = SaveSinkRegistry.sanitizeName(em.toString());
        assertTrue(emOut.endsWith(".mp4"));
        assertTrue(emOut.getBytes(StandardCharsets.UTF_8).length <= 240);
        assertFalse(Character.isHighSurrogate(emOut.charAt(emOut.length() - 5)));
    }
}
