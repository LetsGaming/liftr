package dev.liftr.app;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.URISyntaxException;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * The rules of the in-app update that need no Android classes, so JVM tests cover them. The web
 * view passes the download URL and the digest in, and everything here is checked again natively:
 * a compromised web view must not be able to make the app download or install another file.
 */
final class UpdateRules {

    static final long DAY_MS = 24L * 60 * 60 * 1000;

    private static final String ASSET_HOST = "github.com";
    /** The CDN that github.com redirects a release asset to (README and SECURITY outbound tables). */
    private static final String CDN_HOST = "release-assets.githubusercontent.com";
    private static final Pattern ASSET_PATH = Pattern.compile(
        "/LetsGaming/liftr/releases/download/v?\\d{1,4}\\.\\d{1,4}\\.\\d{1,4}/liftr-\\d{1,4}\\.\\d{1,4}\\.\\d{1,4}\\.apk"
    );
    private static final Pattern DEBUG_PATH = Pattern.compile("/liftr-\\d{1,4}\\.\\d{1,4}\\.\\d{1,4}\\.apk");
    private static final Pattern TAG = Pattern.compile("v?(\\d{1,4}\\.\\d{1,4}\\.\\d{1,4})");
    private static final Pattern SHA256 = Pattern.compile("sha256:([0-9a-fA-F]{64})");

    private UpdateRules() {}

    /** The first address is short. The signed Location of the CDN is 941 characters today (2026-12-06); the bound leaves room for a longer token. */
    private static final int MAX_FIRST_URL = 2048;
    private static final int MAX_CDN_URL = 4096;

    private static URI parse(String url, int maxLength) {
        if (url == null || url.isEmpty() || url.length() > maxLength) return null;
        for (int i = 0; i < url.length(); i++) {
            char c = url.charAt(i);
            if (c <= 0x20 || c >= 0x7f || c == '\\') return null;
        }
        try {
            URI uri = new URI(url);
            if (uri.getRawUserInfo() != null || uri.getPort() != -1 || uri.getHost() == null) return null;
            return uri;
        } catch (URISyntaxException err) {
            return null;
        }
    }

    private static boolean isLoopback(URI uri, boolean debuggable) {
        return debuggable && "http".equals(uri.getScheme()) && "localhost".equals(uri.getHost());
    }

    /** The URL the web view may ask the app to download: the release asset of this project, or in a
     *  debuggable build also a loopback address (the emulator proof; a release build never takes it). */
    static boolean isAllowedApkUrl(String url, boolean debuggable) {
        if (url == null) return false;
        if (debuggable && url.startsWith("http://localhost:")) return isDebugApkUrl(url);
        URI uri = parse(url, MAX_FIRST_URL);
        if (uri == null) return false;
        return (
            "https".equals(uri.getScheme()) &&
            ASSET_HOST.equals(uri.getHost()) &&
            uri.getRawQuery() == null &&
            uri.getRawFragment() == null &&
            uri.getRawPath() != null &&
            ASSET_PATH.matcher(uri.getRawPath()).matches()
        );
    }

    private static boolean isDebugApkUrl(String url) {
        if (url == null || url.length() > 2048) return false;
        for (int i = 0; i < url.length(); i++) {
            char c = url.charAt(i);
            if (c <= 0x20 || c >= 0x7f || c == '\\') return false;
        }
        try {
            URI uri = new URI(url);
            return (
                uri.getRawUserInfo() == null &&
                uri.getPort() > 0 &&
                "localhost".equals(uri.getHost()) &&
                uri.getRawQuery() == null &&
                uri.getRawFragment() == null &&
                uri.getRawPath() != null &&
                DEBUG_PATH.matcher(uri.getRawPath()).matches()
            );
        } catch (URISyntaxException err) {
            return false;
        }
    }

    /** Where a redirect may lead: the asset path on github.com, or any path on the release CDN. */
    static boolean isAllowedRedirect(String url, boolean debuggable) {
        if (url == null) return false;
        if (debuggable && url.startsWith("http://localhost:")) return isDebugApkUrl(url);
        URI uri = parse(url, MAX_CDN_URL);
        if (uri == null || !"https".equals(uri.getScheme())) return false;
        String path = uri.getRawPath();
        if (path == null || path.isEmpty() || !path.startsWith("/")) return false;
        if (CDN_HOST.equals(uri.getHost())) return true;
        return (
            ASSET_HOST.equals(uri.getHost()) &&
            url.length() <= MAX_FIRST_URL &&
            uri.getRawQuery() == null &&
            ASSET_PATH.matcher(path).matches()
        );
    }

    /** The lowercase hex of "sha256:<64 hex>", or null for anything else. */
    static String parseDigest(String digest) {
        if (digest == null) return null;
        java.util.regex.Matcher m = SHA256.matcher(digest);
        return m.matches() ? m.group(1).toLowerCase(Locale.ROOT) : null;
    }

    static String sha256Hex(File file) throws IOException {
        try (InputStream in = new FileInputStream(file)) {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] buf = new byte[64 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) md.update(buf, 0, n);
            return hex(md.digest());
        } catch (NoSuchAlgorithmException err) {
            throw new IllegalStateException(err);
        }
    }

    static String hex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) sb.append(String.format(Locale.ROOT, "%02x", b));
        return sb.toString();
    }

    static boolean digestMatches(File file, String expectedHex) throws IOException {
        if (expectedHex == null || expectedHex.length() != 64) return false;
        byte[] actual = sha256Hex(file).getBytes(java.nio.charset.StandardCharsets.US_ASCII);
        byte[] expected = expectedHex.toLowerCase(Locale.ROOT).getBytes(java.nio.charset.StandardCharsets.US_ASCII);
        return MessageDigest.isEqual(actual, expected);
    }

    static boolean isNewerVersionCode(long installed, long candidate) {
        return candidate > installed;
    }

    /** True when both sides are signed by exactly the same certificates (compared by SHA-256). */
    static boolean signersMatch(List<byte[]> installed, List<byte[]> candidate) {
        if (installed == null || candidate == null || installed.isEmpty() || candidate.isEmpty()) return false;
        return hexSet(installed).equals(hexSet(candidate));
    }

    private static Set<String> hexSet(List<byte[]> certs) {
        Set<String> out = new HashSet<>();
        for (byte[] cert : certs) out.add(hex(cert));
        return out;
    }

    /** The file name of the release asset for a tag, or null when the tag is not X.Y.Z. */
    static String fileNameForTag(String tag) {
        if (tag == null) return null;
        java.util.regex.Matcher m = TAG.matcher(tag);
        return m.matches() ? "liftr-" + m.group(1) + ".apk" : null;
    }

    /** Deletes the files of `dir` that were last changed more than `maxAgeMs` before `nowMs`. */
    static int deleteOlderThan(File dir, long nowMs, long maxAgeMs) {
        File[] files = dir.listFiles();
        if (files == null) return 0;
        List<File> old = new ArrayList<>();
        for (File f : files) if (f.isFile() && nowMs - f.lastModified() > maxAgeMs) old.add(f);
        int n = 0;
        for (File f : old) if (f.delete()) n++;
        return n;
    }

    static int deleteAll(File dir) {
        File[] files = dir.listFiles();
        if (files == null) return 0;
        int n = 0;
        for (File f : files) if (f.isFile() && f.delete()) n++;
        return n;
    }

    /** True when an install result belongs to the session that this app committed last. */
    static boolean isCurrentSession(int current, int reported) {
        return current >= 0 && current == reported;
    }

    static boolean isNoSpaceCause(Throwable err) {
        return err instanceof IOException && isNoSpace((IOException) err);
    }

    /** A write that failed because the device is full. */
    static boolean isNoSpace(IOException err) {
        String m = err.getMessage();
        return m != null && (m.contains("ENOSPC") || m.contains("No space left"));
    }

    /** Where Chromium keeps the service worker registrations and caches of the app's web view. */
    static File serviceWorkerDir(File dataDir) {
        return new File(dataDir, "app_webview/Default/Service Worker");
    }

    /** Deletes a file or a folder with everything below it. A missing path is not an error. */
    static void deleteTree(File file) {
        File[] children = file.listFiles();
        if (children != null) for (File child : children) deleteTree(child);
        file.delete();
    }
}
