package dev.liftr.app;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Downloads the release APK with HttpURLConnection. Redirects are followed by hand so that every
 * hop is checked against the allow-list (UpdateRules). A partial file is kept and continued with a
 * Range request. No cookies, tokens or credentials are sent, and the URL is never logged.
 */
final class ApkDownloader {

    static final long MAX_BYTES = 200L * 1024 * 1024;
    private static final int MAX_REDIRECTS = 5;
    private static final int CONNECT_TIMEOUT_MS = 15_000;
    private static final int READ_TIMEOUT_MS = 30_000;

    interface Progress {
        void onProgress(long done, long total);
    }

    /** `code` is one of: url_rejected, redirect_rejected, http, too_large, storage, network, incomplete, cancelled. */
    static final class DownloadException extends Exception {
        final String code;

        DownloadException(String code, Throwable cause) {
            super(code, cause);
            this.code = code;
        }

        DownloadException(String code) {
            this(code, null);
        }
    }

    private ApkDownloader() {}

    static long download(String url, File part, File out, boolean debuggable, Progress progress, AtomicBoolean cancelled)
        throws DownloadException {
        return download(url, part, out, debuggable, progress, cancelled, MAX_BYTES);
    }

    static long download(
        String url,
        File part,
        File out,
        boolean debuggable,
        Progress progress,
        AtomicBoolean cancelled,
        long maxBytes
    ) throws DownloadException {
        if (!UpdateRules.isAllowedApkUrl(url, debuggable)) throw new DownloadException("url_rejected");
        out.delete();
        boolean retriedFromStart = false;
        for (;;) {
            long have = part.isFile() ? part.length() : 0;
            HttpURLConnection conn = null;
            try {
                conn = open(url, have, debuggable);
                int code = conn.getResponseCode();
                if (code == 416 && have > 0 && !retriedFromStart) {
                    part.delete();
                    retriedFromStart = true;
                    continue;
                }
                if (code != 200 && code != 206) throw new DownloadException("http");
                long start = 0;
                long total;
                if (code == 206) {
                    start = parseRangeStart(conn.getHeaderField("Content-Range"));
                    total = parseRangeTotal(conn.getHeaderField("Content-Range"));
                    if (start != have || total <= 0) {
                        part.delete();
                        if (retriedFromStart) throw new DownloadException("http");
                        retriedFromStart = true;
                        continue;
                    }
                } else {
                    total = conn.getContentLengthLong();
                }
                if (total > maxBytes || (total <= 0 && conn.getContentLengthLong() > maxBytes)) {
                    throw new DownloadException("too_large");
                }
                copy(conn, part, code == 206, start, total, progress, cancelled, maxBytes);
                long size = part.length();
                if (total > 0 && size != total) throw new DownloadException("incomplete");
                if (size == 0) throw new DownloadException("incomplete");
                if (!part.renameTo(out)) throw new DownloadException("network", new IOException("rename failed"));
                return size;
            } catch (DownloadException err) {
                throw err;
            } catch (IOException err) {
                if (UpdateRules.isNoSpace(err)) throw new DownloadException("storage", err);
                throw new DownloadException(cancelled.get() ? "cancelled" : "network", err);
            } finally {
                if (conn != null) conn.disconnect();
            }
        }
    }

    private static HttpURLConnection open(String firstUrl, long have, boolean debuggable)
        throws IOException, DownloadException {
        String current = firstUrl;
        for (int hop = 0; hop <= MAX_REDIRECTS; hop++) {
            HttpURLConnection conn = (HttpURLConnection) new URL(current).openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setUseCaches(false);
            conn.setRequestProperty("Accept-Encoding", "identity");
            conn.setRequestProperty("User-Agent", "Liftr-Android-Updater");
            if (have > 0) conn.setRequestProperty("Range", "bytes=" + have + "-");
            int code = conn.getResponseCode();
            if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                String location = conn.getHeaderField("Location");
                conn.disconnect();
                String next;
                try {
                    next = location == null ? null : URI.create(current).resolve(location).toString();
                } catch (IllegalArgumentException err) {
                    throw new DownloadException("redirect_rejected");
                }
                if (!UpdateRules.isAllowedRedirect(next, debuggable)) throw new DownloadException("redirect_rejected");
                current = next;
                continue;
            }
            return conn;
        }
        throw new DownloadException("redirect_rejected");
    }

    private static long parseRangeStart(String header) {
        // "bytes 100-299/300"
        try {
            String spec = header.substring(header.indexOf(' ') + 1);
            return Long.parseLong(spec.substring(0, spec.indexOf('-')));
        } catch (RuntimeException err) {
            return -1;
        }
    }

    private static long parseRangeTotal(String header) {
        try {
            return Long.parseLong(header.substring(header.indexOf('/') + 1));
        } catch (RuntimeException err) {
            return -1;
        }
    }

    private static void copy(
        HttpURLConnection conn,
        File part,
        boolean append,
        long start,
        long total,
        Progress progress,
        AtomicBoolean cancelled,
        long maxBytes
    ) throws IOException, DownloadException {
        long done = start;
        byte[] buf = new byte[32 * 1024];
        try (InputStream in = conn.getInputStream(); FileOutputStream out = new FileOutputStream(part, append)) {
            progress.onProgress(done, total);
            int n;
            while ((n = in.read(buf)) > 0) {
                if (cancelled.get()) throw new DownloadException("cancelled");
                out.write(buf, 0, n);
                done += n;
                if (done > maxBytes) throw new DownloadException("too_large");
                progress.onProgress(done, total);
            }
            out.getFD().sync();
        }
        if (cancelled.get()) throw new DownloadException("cancelled");
    }
}
