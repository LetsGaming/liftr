package dev.liftr.app;

import android.app.NotificationManager;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.os.Build;
import java.io.File;

/** What the app does at the start of its process, before the web view exists. */
final class UpdateState {

    static final String PREFS = "liftr_app_update";
    static final String KEY_VERSION_CODE = "versionCode";
    static final String KEY_INSTALL_REQUESTED_AT = "installRequestedAt";
    static final int NOTIFICATION_ID = 4203;
    /** An install that Android has not finished in this time is forgotten. */
    static final long INSTALL_WINDOW_MS = 30L * 60 * 1000;

    private UpdateState() {}

    static File updateDir(Context context) {
        return new File(context.getCacheDir(), "update");
    }

    static long versionCode(Context context) {
        try {
            PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            return Build.VERSION.SDK_INT >= Build.VERSION_CODES.P ? info.getLongVersionCode() : info.versionCode;
        } catch (PackageManager.NameNotFoundException err) {
            throw new IllegalStateException(err);
        }
    }

    static boolean isDebuggable(Context context) {
        return (context.getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0;
    }

    /**
     * Call from MainActivity.onCreate before super.onCreate, so before any web view of this process
     * exists. On the first start of a new versionCode the service worker storage of the web view is
     * deleted: an old service worker would otherwise answer the first launch with the web files of
     * the previous version, and the new files in the APK would never load. Downloaded APKs are
     * removed then too. The update notification is removed at every start.
     */
    static void onStart(Context context) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        long current = versionCode(context);
        if (prefs.getLong(KEY_VERSION_CODE, -1) != current) {
            UpdateRules.deleteTree(UpdateRules.serviceWorkerDir(context.getDataDir()));
            UpdateRules.deleteAll(updateDir(context));
            prefs.edit().putLong(KEY_VERSION_CODE, current).remove(KEY_INSTALL_REQUESTED_AT).commit();
        } else {
            UpdateRules.deleteOlderThan(updateDir(context), System.currentTimeMillis(), UpdateRules.DAY_MS);
        }
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm != null) nm.cancel(NOTIFICATION_ID);
    }
}
