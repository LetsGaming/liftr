package dev.liftr.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInstaller;

/** Receives the answer of the system installer for the session that AppUpdatePlugin committed. */
public class InstallResultReceiver extends BroadcastReceiver {

    static final String ACTION = "dev.liftr.app.INSTALL_RESULT";

    @Override
    @SuppressWarnings("deprecation")
    public void onReceive(Context context, Intent intent) {
        // A late answer of an older session (after a retry) must not change the state of the current one.
        int sessionId = intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1);
        if (!UpdateRules.isCurrentSession(AppUpdatePlugin.currentSessionId(), sessionId)) return;
        int status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
        String message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE);
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            Intent confirm = intent.getParcelableExtra(Intent.EXTRA_INTENT);
            if (confirm != null) {
                confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                // Android refuses this start while the app is in the background. The sheet can start it again from the foreground.
                AppUpdatePlugin.rememberPendingConfirm(confirm);
                try {
                    context.startActivity(confirm);
                } catch (RuntimeException err) {
                    AppUpdatePlugin.emitInstallResult("blocked", "the system dialog could not be opened");
                    return;
                }
            }
            AppUpdatePlugin.emitInstallResult("pending_user_action", message);
            return;
        }
        if (status == PackageInstaller.STATUS_SUCCESS) {
            AppUpdatePlugin.emitInstallResult("success", message);
            return;
        }
        context
            .getSharedPreferences(UpdateState.PREFS, Context.MODE_PRIVATE)
            .edit()
            .remove(UpdateState.KEY_INSTALL_REQUESTED_AT)
            .apply();
        AppUpdatePlugin.installFinished();
        AppUpdatePlugin.emitInstallResult(failureName(status), message);
    }

    static String failureName(int status) {
        switch (status) {
            case PackageInstaller.STATUS_FAILURE_ABORTED:
                return "aborted";
            case PackageInstaller.STATUS_FAILURE_BLOCKED:
                return "blocked";
            case PackageInstaller.STATUS_FAILURE_CONFLICT:
                return "conflict";
            case PackageInstaller.STATUS_FAILURE_INCOMPATIBLE:
                return "incompatible";
            case PackageInstaller.STATUS_FAILURE_INVALID:
                return "invalid";
            case PackageInstaller.STATUS_FAILURE_STORAGE:
                return "storage";
            default:
                return "failure";
        }
    }
}
