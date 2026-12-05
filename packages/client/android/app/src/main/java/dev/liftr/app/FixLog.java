package dev.liftr.app;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * The fixes of one recording, one JSON object per line, with increasing ids. This file is the source
 * of truth of a live run: it outlives the web view and the app process. Plain Java, so that it runs
 * in a JVM test.
 *
 * <p>A line counts only once its newline is written, so that a reader on another thread, and a start
 * after the process died in the middle of a write, never take half a fix.
 */
final class FixLog {

    private static final Pattern SESSION = Pattern.compile("[A-Za-z0-9-]{8,64}");
    private static final Pattern LINE = Pattern.compile("\\{\"id\":(\\d+),.*\\}");

    private final File file;
    /** Both are read from the file before the first write: a reader needs neither. */
    private long lastId = -1;
    private boolean endsInHalfLine;

    FixLog(File directory, String session) {
        // The session names the file, so it must not hold a path.
        if (session == null || !SESSION.matcher(session).matches()) {
            throw new IllegalArgumentException("invalid session");
        }
        file = new File(directory, session + ".jsonl");
    }

    private void readEnd() throws IOException {
        String content = read();
        endsInHalfLine = !content.isEmpty() && !content.endsWith("\n");
        lastId = 0;
        for (String line : completeLines(content)) {
            lastId = Math.max(lastId, idOf(line));
        }
    }

    /** The time of a fix on the device clock, which the pause times of the app use too. */
    static long fixTimeMs(long nowMs, long nowElapsedNanos, long fixElapsedNanos) {
        return nowMs - (nowElapsedNanos - fixElapsedNanos) / 1_000_000;
    }

    synchronized void append(long timeMs, double lat, double lon, Double ele, Double accuracy) throws IOException {
        if (!isFinite(lat) || !isFinite(lon)) return;
        if (lastId < 0) readEnd();
        File directory = file.getParentFile();
        if (!directory.isDirectory() && !directory.mkdirs()) throw new IOException("cannot create " + directory);
        String line =
            (endsInHalfLine ? "\n" : "") +
            "{\"id\":" + (lastId + 1) +
            ",\"t\":" + timeMs +
            ",\"lat\":" + lat +
            ",\"lon\":" + lon +
            ",\"ele\":" + number(ele) +
            ",\"accuracy\":" + number(accuracy) +
            "}\n";
        // If the write fails, a part of the line can be in the file.
        endsInHalfLine = true;
        try (OutputStream out = new FileOutputStream(file, true)) {
            out.write(line.getBytes(StandardCharsets.UTF_8));
        }
        endsInHalfLine = false;
        lastId++;
    }

    synchronized List<String> linesAfter(long id) throws IOException {
        List<String> lines = new ArrayList<>();
        for (String line : completeLines(read())) {
            if (idOf(line) > id) lines.add(line);
        }
        return lines;
    }

    synchronized void delete() throws IOException {
        if (file.exists() && !file.delete()) throw new IOException("cannot delete " + file);
        lastId = 0;
        endsInHalfLine = false;
    }

    private String read() throws IOException {
        if (!file.exists()) return "";
        byte[] bytes = new byte[(int) file.length()];
        int length = 0;
        try (InputStream in = new FileInputStream(file)) {
            int count;
            while (length < bytes.length && (count = in.read(bytes, length, bytes.length - length)) != -1) {
                length += count;
            }
        }
        return new String(bytes, 0, length, StandardCharsets.UTF_8);
    }

    private static List<String> completeLines(String content) {
        List<String> lines = new ArrayList<>();
        int start = 0;
        for (int end = content.indexOf('\n'); end != -1; end = content.indexOf('\n', start)) {
            String line = content.substring(start, end);
            if (LINE.matcher(line).matches()) lines.add(line);
            start = end + 1;
        }
        return lines;
    }

    private static long idOf(String line) {
        Matcher matcher = LINE.matcher(line);
        return matcher.matches() ? Long.parseLong(matcher.group(1)) : 0;
    }

    private static boolean isFinite(double value) {
        return !Double.isNaN(value) && !Double.isInfinite(value);
    }

    private static String number(Double value) {
        return value == null || !isFinite(value) ? "null" : value.toString();
    }
}
