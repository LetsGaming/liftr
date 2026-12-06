package dev.liftr.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.Collections;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class UpdateRulesTest {

    private static final String GOOD = "https://github.com/LetsGaming/liftr/releases/download/v1.10.0/liftr-1.10.0.apk";

    @Rule
    public TemporaryFolder tmp = new TemporaryFolder();

    @Test
    public void acceptsTheRealReleaseAssetUrl() {
        assertTrue(UpdateRules.isAllowedApkUrl(GOOD, false));
        assertTrue(UpdateRules.isAllowedApkUrl(GOOD.replace("v1.10.0/", "1.10.0/"), false));
    }

    @Test
    public void rejectsEveryOtherShapeOfTheFirstUrl() {
        String[] bad = {
            null,
            "",
            GOOD.replace("https:", "http:"),
            GOOD.replace("github.com", "evil.example"),
            GOOD.replace("github.com", "github.com.evil.example"),
            GOOD.replace("github.com", "api.github.com"),
            GOOD.replace("github.com", "release-assets.githubusercontent.com"),
            GOOD.replace("https://", "https://user@"),
            GOOD.replace("https://", "https://user:pw@"),
            GOOD.replace("https://github.com", "https://github.com:8443"),
            GOOD.replace("https://github.com", "https://github.com:443"),
            GOOD + "?token=1",
            GOOD + "#frag",
            GOOD.replace("LetsGaming", "Other"),
            GOOD.replace("/liftr/", "/other/"),
            GOOD.replace("liftr-1.10.0.apk", "liftr-1.10.0.zip"),
            GOOD.replace("liftr-1.10.0.apk", "evil.apk"),
            GOOD.replace("/v1.10.0/", "/v1.10.0/../../x/"),
            GOOD.replace("/download/", "/download/%2e%2e/"),
            GOOD.replace("/v1.10.0/", "/v1.10/"),
            GOOD.replace("liftr-1.10.0.apk", "liftr-1.10.0.apk/extra"),
            GOOD.replace("https://github.com", "https://github.com\\@evil.example"),
            GOOD.replace("https://", "https:/"),
            GOOD.replace("https://github.com/", "https://github.com//"),
            " " + GOOD,
            GOOD + " ",
            GOOD + "\n",
            "file:///data/liftr-1.10.0.apk",
            "javascript:alert(1)",
            "https://github.com@evil.example/LetsGaming/liftr/releases/download/v1.10.0/liftr-1.10.0.apk",
        };
        for (String url : bad) {
            assertFalse("must reject: " + url, UpdateRules.isAllowedApkUrl(url, false));
        }
    }

    @Test
    public void acceptsOnlyLoopbackHttpInADebuggableBuild() {
        String local = "http://localhost:4455/liftr-1.11.0.apk";
        assertTrue(UpdateRules.isAllowedApkUrl(local, true));
        assertFalse(UpdateRules.isAllowedApkUrl(local, false));
        assertFalse(UpdateRules.isAllowedApkUrl("http://evil.example:4455/liftr-1.11.0.apk", true));
        assertFalse(UpdateRules.isAllowedApkUrl("http://localhost.evil.example/liftr-1.11.0.apk", true));
        assertFalse(UpdateRules.isAllowedApkUrl("http://u@localhost:4455/liftr-1.11.0.apk", true));
        assertFalse(UpdateRules.isAllowedApkUrl("http://localhost:4455/other.apk", true));
    }

    @Test
    public void followsRedirectsOnlyToTheAllowList() {
        assertTrue(
            UpdateRules.isAllowedRedirect("https://release-assets.githubusercontent.com/github-production-release-asset/1/2?sig=abc&x=1", false)
        );
        assertTrue(UpdateRules.isAllowedRedirect(GOOD, false));
        String[] bad = {
            "http://release-assets.githubusercontent.com/a",
            "https://release-assets.githubusercontent.com.evil.example/a",
            "https://evil.example/a",
            "https://objects.githubusercontent.com/a",
            "https://raw.githubusercontent.com/a",
            "https://u@release-assets.githubusercontent.com/a",
            "https://release-assets.githubusercontent.com:8443/a",
            "https://release-assets.githubusercontent.com",
            "https://github.com/login",
            "ftp://release-assets.githubusercontent.com/a",
            "",
            null,
        };
        for (String url : bad) {
            assertFalse("must reject: " + url, UpdateRules.isAllowedRedirect(url, false));
        }
        assertTrue(UpdateRules.isAllowedRedirect("http://localhost:4455/liftr-1.11.0.apk", true));
        assertFalse(UpdateRules.isAllowedRedirect("http://localhost:4455/liftr-1.11.0.apk", false));
    }

    @Test
    public void readsOnlyAWellFormedSha256Digest() {
        String hex = "7b4b0742a2b535c9606dd82c0b6248795d16f23be0ced8e449ec7c392c1a01aa";
        assertEquals(hex, UpdateRules.parseDigest("sha256:" + hex));
        assertEquals(hex, UpdateRules.parseDigest("sha256:" + hex.toUpperCase()));
        assertNull(UpdateRules.parseDigest(null));
        assertNull(UpdateRules.parseDigest(""));
        assertNull(UpdateRules.parseDigest(hex));
        assertNull(UpdateRules.parseDigest("sha1:" + hex));
        assertNull(UpdateRules.parseDigest("sha256:" + hex.substring(1)));
        assertNull(UpdateRules.parseDigest("sha256:" + hex + "0"));
        assertNull(UpdateRules.parseDigest("sha256:" + hex.replace('7', 'z')));
    }

    @Test
    public void comparesTheFileDigestWithTheExpectedOne() throws IOException {
        File file = tmp.newFile("a.apk");
        Files.write(file.toPath(), "abc".getBytes(StandardCharsets.UTF_8));
        String abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        assertEquals(abc, UpdateRules.sha256Hex(file));
        assertTrue(UpdateRules.digestMatches(file, abc));
        assertTrue(UpdateRules.digestMatches(file, abc.toUpperCase()));
        assertFalse(UpdateRules.digestMatches(file, abc.replace('b', 'c')));
        assertFalse(UpdateRules.digestMatches(file, null));
        assertFalse(UpdateRules.digestMatches(tmp.newFile("empty.apk"), abc));
    }

    @Test
    public void acceptsOnlyAHigherVersionCode() {
        assertTrue(UpdateRules.isNewerVersionCode(5, 6));
        assertFalse(UpdateRules.isNewerVersionCode(5, 5));
        assertFalse(UpdateRules.isNewerVersionCode(5, 4));
        assertTrue(UpdateRules.isNewerVersionCode(Integer.MAX_VALUE, Integer.MAX_VALUE + 1L));
    }

    @Test
    public void requiresTheSameSetOfSigners() {
        byte[] a = {1, 2, 3};
        byte[] b = {4, 5, 6};
        assertTrue(UpdateRules.signersMatch(Arrays.asList(a), Arrays.asList(new byte[] {1, 2, 3})));
        assertTrue(UpdateRules.signersMatch(Arrays.asList(a, b), Arrays.asList(b, a)));
        assertFalse(UpdateRules.signersMatch(Arrays.asList(a), Arrays.asList(b)));
        assertFalse(UpdateRules.signersMatch(Arrays.asList(a), Arrays.asList(a, b)));
        assertFalse(UpdateRules.signersMatch(Arrays.asList(a, b), Arrays.asList(a)));
        assertFalse(UpdateRules.signersMatch(Collections.<byte[]>emptyList(), Collections.<byte[]>emptyList()));
        assertFalse(UpdateRules.signersMatch(Arrays.asList(a), Collections.<byte[]>emptyList()));
        assertFalse(UpdateRules.signersMatch(null, Arrays.asList(a)));
    }

    @Test
    public void cleansFilesOlderThanADayAndKeepsFreshOnes() throws IOException {
        File dir = tmp.newFolder("update");
        long now = 10L * UpdateRules.DAY_MS;
        File old = new File(dir, "old.apk.part");
        File fresh = new File(dir, "fresh.apk.part");
        Files.write(old.toPath(), new byte[] {1});
        Files.write(fresh.toPath(), new byte[] {1});
        assertTrue(old.setLastModified(now - UpdateRules.DAY_MS - 1));
        assertTrue(fresh.setLastModified(now - UpdateRules.DAY_MS + 60_000));
        assertEquals(1, UpdateRules.deleteOlderThan(dir, now, UpdateRules.DAY_MS));
        assertFalse(old.exists());
        assertTrue(fresh.exists());
    }

    @Test
    public void deletesEverythingInTheUpdateFolder() throws IOException {
        File dir = tmp.newFolder("all");
        Files.write(new File(dir, "a.apk").toPath(), new byte[] {1});
        Files.write(new File(dir, "b.apk.part").toPath(), new byte[] {1});
        assertEquals(2, UpdateRules.deleteAll(dir));
        assertEquals(0, dir.listFiles().length);
        assertEquals(0, UpdateRules.deleteAll(new File(dir, "missing")));
    }

    @Test
    public void namesFilesOnlyFromAValidatedTag() {
        assertEquals("liftr-1.10.0.apk", UpdateRules.fileNameForTag("v1.10.0"));
        assertEquals("liftr-1.10.0.apk", UpdateRules.fileNameForTag("1.10.0"));
        assertNull(UpdateRules.fileNameForTag("../x"));
        assertNull(UpdateRules.fileNameForTag("v1.10"));
        assertNull(UpdateRules.fileNameForTag(null));
    }

    @Test
    public void deletesAWholeFolderTree() throws IOException {
        File root = tmp.newFolder("tree");
        File nested = new File(root, "a/b");
        assertTrue(nested.mkdirs());
        Files.write(new File(nested, "x").toPath(), new byte[] {1});
        Files.write(new File(root, "y").toPath(), new byte[] {1});
        UpdateRules.deleteTree(root);
        assertFalse(root.exists());
        UpdateRules.deleteTree(root);
    }

    @Test
    public void findsTheServiceWorkerStorageOfTheWebView() {
        File data = new File("/data/user/0/dev.liftr.app");
        assertEquals(new File(data, "app_webview/Default/Service Worker"), UpdateRules.serviceWorkerDir(data));
    }
    /** Shape of a real Location header of github.com for a release asset (2026-12-06, 941 characters,
     *  secrets replaced by filler of the real length). */
    private static String realCdnUrl(int jwtLength) {
        StringBuilder jwt = new StringBuilder();
        while (jwt.length() < jwtLength) jwt.append('a');
        return (
            "https://release-assets.githubusercontent.com/github-production-release-asset/1351793203/3bb0aed9-01e9-4072-8be9-51a1e52e3e12" +
            "?sp=r&sv=2018-11-09&sr=b&spr=https&se=2026-12-06T20%3A01%3A36Z&rscd=attachment%3B+filename%3Dliftr-1.10.0.apk" +
            "&rsct=application%2Fvnd.android.package-archive&skoid=00000000-0000-0000-0000-000000000000" +
            "&sktid=00000000-0000-0000-0000-000000000000&skt=2026-12-06T19%3A01%3A23Z&ske=2026-12-06T20%3A01%3A36Z&sks=b&skv=2018-11-09" +
            "&sig=" + "b".repeat(44) + "%3D&jwt=" + jwt +
            "&response-content-disposition=attachment%3B%20filename%3Dliftr-1.10.0.apk" +
            "&response-content-type=application%2Fvnd.android.package-archive"
        );
    }

    @Test
    public void acceptsTheRealSignedCdnLocationOfGithub() {
        String real = realCdnUrl(307);
        assertTrue(real.length() > 900 && real.length() < 1000);
        assertTrue(UpdateRules.isAllowedRedirect(real, false));
        // A longer token than today's still fits, up to the bound.
        assertTrue(UpdateRules.isAllowedRedirect(realCdnUrl(2500), false));
    }

    @Test
    public void boundsTheCdnLocationAt4096CharactersButTheFirstUrlAt2048() {
        String base = realCdnUrl(0);
        int fill = 4096 - base.length();
        assertEquals(4096, realCdnUrl(fill).length());
        assertTrue(UpdateRules.isAllowedRedirect(realCdnUrl(fill), false));
        assertFalse(UpdateRules.isAllowedRedirect(realCdnUrl(fill + 1), false));
        String longAsset = GOOD.replace("liftr-1.10.0.apk", "liftr-1.10.0.apk") + "?" + "a".repeat(2100);
        assertFalse(UpdateRules.isAllowedApkUrl(longAsset, false));
    }

    @Test
    public void theFirstHopStillRejectsAnyQueryAndTheGithubRedirectToo() {
        assertFalse(UpdateRules.isAllowedApkUrl(GOOD + "?sp=r", false));
        assertFalse(UpdateRules.isAllowedRedirect(GOOD + "?sp=r", false));
        assertFalse(UpdateRules.isAllowedApkUrl(realCdnUrl(307), false));
        assertFalse(UpdateRules.isAllowedRedirect(realCdnUrl(307).replace("release-assets.githubusercontent.com", "github.com"), false));
        // Only the form that GitHub really sends: no raw spaces, quotes or control characters.
        assertFalse(UpdateRules.isAllowedRedirect(realCdnUrl(10) + " x", false));
        assertFalse(UpdateRules.isAllowedRedirect(realCdnUrl(10) + "\"", false));
    }

    @Test
    public void ignoresAnInstallResultOfAnotherSession() {
        assertTrue(UpdateRules.isCurrentSession(7, 7));
        assertFalse(UpdateRules.isCurrentSession(7, 6));
        assertFalse(UpdateRules.isCurrentSession(-1, 6));
    }

    @Test
    public void recognizesAFullDisk() {
        assertTrue(UpdateRules.isNoSpace(new IOException("write failed: ENOSPC (No space left on device)")));
        assertTrue(UpdateRules.isNoSpace(new IOException("No space left on device")));
        assertFalse(UpdateRules.isNoSpace(new IOException("Connection reset")));
        assertFalse(UpdateRules.isNoSpace(new IOException()));
    }
}
