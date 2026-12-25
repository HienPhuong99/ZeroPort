package io.github.hienphuong99.zeroport;

import java.io.File;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Pure Java 8 (minSdk 24) registry managing in-flight Android file saves so MediaStore IS_PENDING
 * entries and partial files are always closed and deleted on flush, close, commit, or abort errors.
 */
final class SaveSinkRegistry {
    interface Entry {
        OutputStream openStream() throws Exception;
        boolean commit() throws Exception;
        void delete();
    }

    interface Creator {
        Entry create(String cleanName, String mime) throws Exception;
    }

    // Android ext4/f2fs limits file names to 255 UTF-8 bytes; reserve room for " (9999)" uniqueness suffix.
    private static final int MAX_NAME_BYTES = 240;

    private static final class Sink {
        final OutputStream out;
        final Entry entry;
        boolean closed = false;

        Sink(OutputStream out, Entry entry) {
            this.out = out;
            this.entry = entry;
        }
    }

    private final Map<Integer, Sink> sinks = new ConcurrentHashMap<Integer, Sink>();
    private final AtomicInteger nextId = new AtomicInteger(1);

    int open(String name, String mime, Creator creator) {
        String clean = sanitizeName(name);
        String type = (mime == null) ? "" : mime.trim();
        if (type.isEmpty()) {
            type = "application/octet-stream";
        }
        Entry entry = null;
        OutputStream os = null;
        try {
            entry = creator.create(clean, type);
            if (entry == null) {
                return -1;
            }
            os = entry.openStream();
            if (os == null) {
                deleteQuietly(entry);
                return -1;
            }
            int id = nextId.getAndIncrement();
            sinks.put(id, new Sink(os, entry));
            return id;
        } catch (Exception e) {
            closeQuietly(os);
            deleteQuietly(entry);
            return -1;
        }
    }

    boolean write(int id, byte[] bytes) {
        if (bytes == null) {
            return false;
        }
        Sink s = sinks.get(id);
        if (s == null) {
            return false;
        }
        synchronized (s) {
            if (s.closed) {
                return false;
            }
            try {
                s.out.write(bytes);
                return true;
            } catch (Exception e) {
                return false;
            }
        }
    }

    boolean close(int id, boolean ok) {
        Sink s = sinks.remove(id);
        if (s == null) {
            return false;
        }
        synchronized (s) {
            if (s.closed) {
                return false;
            }
            s.closed = true;
            boolean streamClosed = false;
            boolean committed = false;
            try {
                if (ok) {
                    s.out.flush();
                }
                streamClosed = true;
                s.out.close();
                if (ok) {
                    committed = s.entry.commit();
                }
                return committed;
            } catch (Exception e) {
                return false;
            } finally {
                if (!streamClosed) {
                    closeQuietly(s.out);
                }
                if (!committed) {
                    deleteQuietly(s.entry);
                }
            }
        }
    }

    void abortAll() {
        for (Integer id : new ArrayList<Integer>(sinks.keySet())) {
            close(id.intValue(), false);
        }
    }

    int activeCount() {
        return sinks.size();
    }

    static String sanitizeName(String raw) {
        String clean = (raw == null ? "" : raw).replaceAll("[/\\\\<>:\"|?*\\x00-\\x1f]", "_").trim();
        if (clean.isEmpty() || ".".equals(clean) || "..".equals(clean)) {
            return "file";
        }
        if (utf8Len(clean) <= MAX_NAME_BYTES) {
            return clean;
        }
        int dot = clean.lastIndexOf('.');
        String stem = clean;
        String ext = "";
        if (dot > 0) {
            String candExt = clean.substring(dot);
            if (utf8Len(candExt) < 32) {
                stem = clean.substring(0, dot);
                ext = candExt;
            }
        }
        int stemBudget = MAX_NAME_BYTES - utf8Len(ext);
        String truncated = truncateUtf8(stem, stemBudget);
        if (truncated.isEmpty()) {
            return ext.isEmpty() ? "file" : ("file" + ext);
        }
        return truncated + ext;
    }

    private static int utf8Len(String s) {
        return s.getBytes(StandardCharsets.UTF_8).length;
    }

    private static String truncateUtf8(String s, int maxBytes) {
        int bytes = 0;
        int i = 0;
        while (i < s.length()) {
            int cp = s.codePointAt(i);
            int charCount = Character.charCount(cp);
            int cpBytes = new String(Character.toChars(cp)).getBytes(StandardCharsets.UTF_8).length;
            if (bytes + cpBytes > maxBytes) {
                break;
            }
            bytes += cpBytes;
            i += charCount;
        }
        return s.substring(0, i);
    }

    static File createUniqueFile(File dir, String name) throws IOException {
        String clean = sanitizeName(name);
        int dot = clean.lastIndexOf('.');
        String stem = dot > 0 ? clean.substring(0, dot) : clean;
        String ext = dot > 0 ? clean.substring(dot) : "";
        for (int i = 0; i < 10_000; i++) {
            String candidateName = (i == 0) ? clean : (stem + " (" + i + ")" + ext);
            File cand = new File(dir, candidateName);
            if (cand.createNewFile()) {
                return cand;
            }
        }
        throw new IOException("Could not allocate unique file for " + clean);
    }

    private static void closeQuietly(OutputStream out) {
        if (out == null) {
            return;
        }
        try {
            out.close();
        } catch (Exception ignored) {
        }
    }

    private static void deleteQuietly(Entry entry) {
        if (entry == null) {
            return;
        }
        try {
            entry.delete();
        } catch (Exception ignored) {
        }
    }
}
