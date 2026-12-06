package dev.liftr.app;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.io.BufferedReader;
import java.io.File;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.Locale;
import java.util.Random;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.After;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

/** Runs against a tiny local HTTP server: the debuggable switch lets the downloader use loopback. */
public class ApkDownloaderTest {

    @Rule
    public TemporaryFolder tmp = new TemporaryFolder();

    private ServerSocket server;
    private byte[] body;
    private final AtomicReference<String> lastRange = new AtomicReference<>();

    @Before
    public void start() throws IOException {
        body = new byte[300_000];
        new Random(7).nextBytes(body);
        server = new ServerSocket(0, 10, InetAddress.getByName("127.0.0.1"));
        Thread loop = new Thread(() -> {
            while (!server.isClosed()) {
                try (Socket socket = server.accept()) {
                    handle(socket);
                } catch (IOException ignored) {
                    // closed by stop(), or the client hung up (cancel test)
                }
            }
        });
        loop.setDaemon(true);
        loop.start();
    }

    @After
    public void stop() throws IOException {
        server.close();
    }

    private static byte[] ascii(String s) {
        return s.getBytes(StandardCharsets.US_ASCII);
    }

    private void handle(Socket socket) throws IOException {
        BufferedReader in = new BufferedReader(new InputStreamReader(socket.getInputStream(), StandardCharsets.US_ASCII));
        String request = in.readLine();
        String range = null;
        for (String line = in.readLine(); line != null && !line.isEmpty(); line = in.readLine()) {
            if (line.toLowerCase(Locale.ROOT).startsWith("range:")) range = line.substring(6).trim();
        }
        String path = request.split(" ")[1];
        OutputStream out = socket.getOutputStream();
        if (path.equals("/liftr-1.12.0.apk")) {
            out.write(ascii("HTTP/1.1 302 Found\r\nLocation: https://evil.example/liftr-1.12.0.apk\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"));
        } else if (path.equals("/liftr-1.13.0.apk")) {
            out.write(ascii("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"));
        } else if (path.equals("/liftr-1.14.0.apk")) {
            out.write(ascii("HTTP/1.1 302 Found\r\nLocation: /liftr-1.11.0.apk\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"));
        } else {
            lastRange.set(range);
            int from = range == null ? 0 : Integer.parseInt(range.replace("bytes=", "").replace("-", ""));
            int length = body.length - from;
            String head = range == null
                ? "HTTP/1.1 200 OK\r\n"
                : "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes " + from + "-" + (body.length - 1) + "/" + body.length + "\r\n";
            out.write(ascii(head + "Content-Length: " + length + "\r\nConnection: close\r\n\r\n"));
            out.write(body, from, length);
        }
        out.flush();
    }

    private String url(String name) {
        return "http://localhost:" + server.getLocalPort() + "/" + name;
    }

    private static final ApkDownloader.Progress NOOP = (done, total) -> {};

    @Test
    public void downloadsTheFileAndReportsProgress() throws Exception {
        File part = new File(tmp.getRoot(), "a.part");
        File out = new File(tmp.getRoot(), "a.apk");
        AtomicReference<Long> last = new AtomicReference<>(0L);
        long size = ApkDownloader.download(url("liftr-1.11.0.apk"), part, out, true, (done, total) -> {
            assertEquals(body.length, total);
            last.set(done);
        }, new AtomicBoolean(false));
        assertEquals(body.length, size);
        assertEquals(body.length, (long) last.get());
        assertArrayEquals(body, Files.readAllBytes(out.toPath()));
        assertFalse(part.exists());
    }

    @Test
    public void resumesFromAPartialFileWithARangeRequest() throws Exception {
        File part = new File(tmp.getRoot(), "b.part");
        File out = new File(tmp.getRoot(), "b.apk");
        Files.write(part.toPath(), Arrays.copyOf(body, 100_000));
        ApkDownloader.download(url("liftr-1.11.0.apk"), part, out, true, NOOP, new AtomicBoolean(false));
        assertEquals("bytes=100000-", lastRange.get());
        assertArrayEquals(body, Files.readAllBytes(out.toPath()));
    }

    @Test
    public void refusesARedirectOutsideTheAllowList() {
        File out = new File(tmp.getRoot(), "c.apk");
        try {
            ApkDownloader.download(url("liftr-1.12.0.apk"), new File(tmp.getRoot(), "c.part"), out, true, NOOP, new AtomicBoolean(false));
            fail("must refuse");
        } catch (ApkDownloader.DownloadException err) {
            assertEquals("redirect_rejected", err.code);
        }
        assertFalse(out.exists());
    }

    @Test
    public void followsARedirectInsideTheAllowList() throws Exception {
        File out = new File(tmp.getRoot(), "d.apk");
        ApkDownloader.download(url("liftr-1.14.0.apk"), new File(tmp.getRoot(), "d.part"), out, true, NOOP, new AtomicBoolean(false));
        assertArrayEquals(body, Files.readAllBytes(out.toPath()));
    }

    @Test
    public void rejectsAUrlOutsideTheAllowListBeforeAnyRequest() {
        try {
            ApkDownloader.download(url("liftr-1.11.0.apk"), new File(tmp.getRoot(), "e.part"), new File(tmp.getRoot(), "e.apk"), false, NOOP, new AtomicBoolean(false));
            fail("must refuse");
        } catch (ApkDownloader.DownloadException err) {
            assertEquals("url_rejected", err.code);
        }
    }

    @Test
    public void reportsAnHttpErrorAndLeavesNoFinalFile() {
        File out = new File(tmp.getRoot(), "f.apk");
        try {
            ApkDownloader.download(url("liftr-1.13.0.apk"), new File(tmp.getRoot(), "f.part"), out, true, NOOP, new AtomicBoolean(false));
            fail("must fail");
        } catch (ApkDownloader.DownloadException err) {
            assertEquals("http", err.code);
        }
        assertFalse(out.exists());
    }

    @Test
    public void stopsOnCancelAndKeepsThePartForAResume() {
        File part = new File(tmp.getRoot(), "g.part");
        File out = new File(tmp.getRoot(), "g.apk");
        AtomicBoolean cancelled = new AtomicBoolean(false);
        try {
            ApkDownloader.download(url("liftr-1.11.0.apk"), part, out, true, (done, total) -> {
                if (done > 0) cancelled.set(true);
            }, cancelled);
            fail("must cancel");
        } catch (ApkDownloader.DownloadException err) {
            assertEquals("cancelled", err.code);
        }
        assertFalse(out.exists());
        assertTrue(part.exists());
    }

    @Test
    public void refusesAFileOverTheSizeCap() {
        try {
            ApkDownloader.download(url("liftr-1.11.0.apk"), new File(tmp.getRoot(), "h.part"), new File(tmp.getRoot(), "h.apk"), true, NOOP, new AtomicBoolean(false), 1000);
            fail("must refuse");
        } catch (ApkDownloader.DownloadException err) {
            assertEquals("too_large", err.code);
        }
    }
}
