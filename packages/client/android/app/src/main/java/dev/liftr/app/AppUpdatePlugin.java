package dev.liftr.app;

import android.content.Context;
import android.content.Intent;
import android.content.IntentSender;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.content.pm.SigningInfo;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.app.PendingIntent;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * The app's side of the in-app update (lib/appUpdate.ts). The web view only passes the release URL
 * and digest it got from the server; every check that protects the install runs here: the URL
 * allow-list, the SHA-256 of the file, the package name, the signing certificates and the version
 * code. The file lives in the app's cache folder. Installing goes through a PackageInstaller
 * session, so no file URI is shared and the FileProvider needs no new path.
 */
@CapacitorPlugin(name = "AppUpdate")
public class AppUpdatePlugin extends Plugin {

    private static final long PROGRESS_INTERVAL_MS = 200;

    private static volatile AppUpdatePlugin instance;
    /** The file that passed verify(), and its digest. install() hashes the bytes again while it copies them. */
    private static volatile File verifiedFile;
    private static volatile String verifiedHex;
    /** The session committed last, so that a late result of an older one is ignored. */
    private static volatile int currentSessionId = -1;
    private static volatile long installStartedAt;
    private static final AtomicBoolean installBusy = new AtomicBoolean(false);
    /** A commit that Android does not answer within this time no longer blocks a new one. */
    private static final long INSTALL_BUSY_MAX_MS = 5L * 60 * 1000;
    /** The system's confirmation screen, kept for a start from the foreground. */
    private static volatile Intent pendingConfirm;

    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final AtomicBoolean cancelled = new AtomicBoolean(false);
    private final AtomicBoolean busy = new AtomicBoolean(false);

    @Override
    public void load() {
        instance = this;
    }

    @Override
    protected void handleOnDestroy() {
        if (instance == this) instance = null;
        worker.shutdown();
    }

    static int currentSessionId() {
        return currentSessionId;
    }

    static void rememberPendingConfirm(Intent confirm) {
        pendingConfirm = confirm;
    }

    static void installFinished() {
        installBusy.set(false);
        currentSessionId = -1;
        pendingConfirm = null;
    }

    private static boolean claimInstall() {
        long now = System.currentTimeMillis();
        if (installBusy.get() && now - installStartedAt > INSTALL_BUSY_MAX_MS) installFinished();
        if (!installBusy.compareAndSet(false, true)) return false;
        installStartedAt = now;
        return true;
    }

    static void emitInstallResult(String status, String message) {
        AppUpdatePlugin plugin = instance;
        if (plugin == null) return;
        JSObject event = new JSObject();
        event.put("status", status);
        event.put("message", message);
        plugin.notifyListeners("installResult", event);
    }

    private File dir() {
        File dir = UpdateState.updateDir(getContext());
        dir.mkdirs();
        return dir;
    }

    @PluginMethod
    public void getInfo(PluginCall call) {
        Context context = getContext();
        PackageManager pm = context.getPackageManager();
        try {
            PackageInfo info = pm.getPackageInfo(context.getPackageName(), 0);
            JSObject result = new JSObject();
            result.put("versionCode", UpdateState.versionCode(context));
            result.put("versionName", info.versionName);
            result.put("canInstall", pm.canRequestPackageInstalls());
            result.put("debuggable", UpdateState.isDebuggable(context));
            call.resolve(result);
        } catch (PackageManager.NameNotFoundException err) {
            call.reject("package info unavailable", err);
        }
    }

    @PluginMethod
    public void download(PluginCall call) {
        String url = call.getString("url");
        String fileName = UpdateRules.fileNameForTag(call.getString("tag"));
        boolean debuggable = UpdateState.isDebuggable(getContext());
        if (fileName == null || !UpdateRules.isAllowedApkUrl(url, debuggable)) {
            call.reject("the download address is not allowed", "url_rejected");
            return;
        }
        if (installBusy.get() || !busy.compareAndSet(false, true)) {
            call.reject("a download or an install is running", "busy");
            return;
        }
        cancelled.set(false);
        verifiedFile = null;
        verifiedHex = null;
        File dir = dir();
        File[] others = dir.listFiles();
        if (others != null) {
            for (File f : others) if (!f.getName().equals(fileName + ".part")) f.delete();
        }
        File part = new File(dir, fileName + ".part");
        File out = new File(dir, fileName);
        worker.execute(() -> {
            long[] lastEmit = {0};
            try {
                long size = ApkDownloader.download(url, part, out, debuggable, (done, total) -> {
                    long now = System.currentTimeMillis();
                    if (now - lastEmit[0] < PROGRESS_INTERVAL_MS && done != total) return;
                    lastEmit[0] = now;
                    JSObject event = new JSObject();
                    event.put("done", done);
                    event.put("total", total);
                    notifyListeners("progress", event);
                }, cancelled);
                JSObject result = new JSObject();
                result.put("size", size);
                call.resolve(result);
            } catch (ApkDownloader.DownloadException err) {
                if (!"network".equals(err.code) && !"incomplete".equals(err.code)) part.delete();
                call.reject("download failed", err.code);
            } finally {
                busy.set(false);
            }
        });
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        cancelled.set(true);
        call.resolve();
    }

    @PluginMethod
    public void verify(PluginCall call) {
        String fileName = UpdateRules.fileNameForTag(call.getString("tag"));
        String digest = call.getString("digest");
        if (fileName == null) {
            call.reject("bad tag", "invalid_apk");
            return;
        }
        worker.execute(() -> {
            File file = new File(dir(), fileName);
            verifiedFile = null;
            verifiedHex = null;
            try {
                if (!file.isFile()) {
                    call.reject("no downloaded file", "no_file");
                    return;
                }
                String expected = UpdateRules.parseDigest(digest);
                if (expected == null) {
                    file.delete();
                    call.reject("the release has no checksum", "digest_missing");
                    return;
                }
                if (!UpdateRules.digestMatches(file, expected)) {
                    file.delete();
                    call.reject("the checksum does not match", "digest_mismatch");
                    return;
                }
                String problem = checkPackage(file, call.getString("tag"));
                if (problem != null) {
                    file.delete();
                    call.reject("the file is not a valid update", problem);
                    return;
                }
                verifiedFile = file;
                verifiedHex = expected;
                JSObject result = new JSObject();
                result.put("size", file.length());
                call.resolve(result);
            } catch (IOException err) {
                call.reject("could not read the file", "invalid_apk");
            }
        });
    }

    /** null when the APK may update this app, else the error code. */
    private String checkPackage(File file, String tag) {
        Context context = getContext();
        PackageManager pm = context.getPackageManager();
        try {
            int flags = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                ? PackageManager.GET_SIGNING_CERTIFICATES
                : PackageManager.GET_SIGNATURES;
            PackageInfo candidate = pm.getPackageArchiveInfo(file.getAbsolutePath(), flags);
            if (candidate == null) return "invalid_apk";
            if (!context.getPackageName().equals(candidate.packageName)) return "package_mismatch";
            PackageInfo installed = pm.getPackageInfo(context.getPackageName(), flags);
            long candidateCode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                ? candidate.getLongVersionCode()
                : candidate.versionCode;
            if (!UpdateRules.isNewerVersionCode(UpdateState.versionCode(context), candidateCode)) return "not_newer";
            String name = UpdateRules.fileNameForTag(tag);
            if (candidate.versionName == null || name == null || !name.equals("liftr-" + candidate.versionName + ".apk")) {
                return "version_mismatch";
            }
            if (!UpdateRules.signersMatch(signerDigests(installed), signerDigests(candidate))) return "signature_mismatch";
            return null;
        } catch (PackageManager.NameNotFoundException | RuntimeException err) {
            return "invalid_apk";
        }
    }

    @SuppressWarnings("deprecation")
    private static List<byte[]> signerDigests(PackageInfo info) {
        List<byte[]> out = new ArrayList<>();
        Signature[] signers = null;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            SigningInfo signing = info.signingInfo;
            if (signing != null) signers = signing.getApkContentsSigners();
        } else {
            signers = info.signatures;
        }
        if (signers == null) return out;
        try {
            for (Signature s : signers) {
                out.add(MessageDigest.getInstance("SHA-256").digest(s.toByteArray()));
            }
        } catch (NoSuchAlgorithmException err) {
            throw new IllegalStateException(err);
        }
        return out;
    }

    @PluginMethod
    public void openInstallSettings(PluginCall call) {
        Intent intent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getContext().getPackageName()));
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            getContext().startActivity(intent);
            call.resolve();
        } catch (RuntimeException err) {
            call.reject("the settings screen did not open", "settings_unavailable");
        }
    }

    @PluginMethod
    public void install(PluginCall call) {
        Context context = getContext();
        PackageManager pm = context.getPackageManager();
        File file = verifiedFile;
        String expected = verifiedHex;
        if (file == null || expected == null || !file.isFile()) {
            call.reject("the file was not verified", "not_verified");
            return;
        }
        if (!pm.canRequestPackageInstalls()) {
            call.reject("installing from this app is not allowed", "install_not_allowed");
            return;
        }
        if (!claimInstall()) {
            call.reject("an install is running", "busy");
            return;
        }
        worker.execute(() -> {
            PackageInstaller installer = pm.getPackageInstaller();
            int sessionId = -1;
            try {
                PackageInstaller.SessionParams params = new PackageInstaller.SessionParams(
                    PackageInstaller.SessionParams.MODE_FULL_INSTALL
                );
                params.setAppPackageName(context.getPackageName());
                params.setSize(file.length());
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED);
                }
                sessionId = installer.createSession(params);
                currentSessionId = sessionId;
                try (PackageInstaller.Session session = installer.openSession(sessionId)) {
                    MessageDigest md = MessageDigest.getInstance("SHA-256");
                    try (InputStream in = new FileInputStream(file); OutputStream out = session.openWrite("liftr.apk", 0, file.length())) {
                        byte[] buf = new byte[64 * 1024];
                        int n;
                        while ((n = in.read(buf)) > 0) {
                            md.update(buf, 0, n);
                            out.write(buf, 0, n);
                        }
                        session.fsync(out);
                    }
                    if (!UpdateRules.hex(md.digest()).equals(expected)) {
                        session.abandon();
                        file.delete();
                        verifiedFile = null;
                        installFinished();
                        call.reject("the file changed after the check", "digest_mismatch");
                        return;
                    }
                    Intent result = new Intent(context, InstallResultReceiver.class).setAction(InstallResultReceiver.ACTION);
                    PendingIntent pending = PendingIntent.getBroadcast(
                        context,
                        sessionId,
                        result,
                        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_MUTABLE
                    );
                    context
                        .getSharedPreferences(UpdateState.PREFS, Context.MODE_PRIVATE)
                        .edit()
                        .putLong(UpdateState.KEY_INSTALL_REQUESTED_AT, System.currentTimeMillis())
                        .commit();
                    IntentSender sender = pending.getIntentSender();
                    session.commit(sender);
                }
                call.resolve();
            } catch (IOException | RuntimeException | NoSuchAlgorithmException err) {
                installFinished();
                if (sessionId >= 0) {
                    try {
                        installer.abandonSession(sessionId);
                    } catch (RuntimeException ignored) {
                        // already gone
                    }
                }
                call.reject("the install did not start", UpdateRules.isNoSpaceCause(err) ? "storage" : "install_failed");
            }
        });
    }

    /** Starts the system's confirmation screen again, from the visible app. */
    @PluginMethod
    public void openPendingInstaller(PluginCall call) {
        Intent confirm = pendingConfirm;
        if (confirm == null || getActivity() == null) {
            call.reject("no installer screen is waiting", "no_pending");
            return;
        }
        try {
            getActivity().startActivity(confirm);
            call.resolve();
        } catch (RuntimeException err) {
            call.reject("the installer screen did not open", "blocked");
        }
    }

    @PluginMethod
    public void cleanup(PluginCall call) {
        verifiedFile = null;
        verifiedHex = null;
        if (!busy.get()) UpdateRules.deleteAll(UpdateState.updateDir(getContext()));
        call.resolve();
    }

}
