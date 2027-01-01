package app.lydia.assistant;

import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(LocalModelPlugin.class);
        registerPlugin(DeviceTtsPlugin.class);
        registerPlugin(DictationPlugin.class);
        registerPlugin(LocalTtsPlugin.class);
        registerPlugin(DeviceControlPlugin.class);
        registerPlugin(AssistantPlugin.class);
        registerPlugin(BrowserPlugin.class);
        registerPlugin(AutomationPlugin.class);
        registerPlugin(PhoneControlPlugin.class);
        registerPlugin(CallPlugin.class);
        registerPlugin(WhisperPlugin.class);
        registerPlugin(DebugPlugin.class);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
        applyLockScreenVisibility(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        applyLockScreenVisibility(intent);
    }

    /**
     * Show over the keyguard / wake the screen ONLY for an assist launch
     * (wake word or default-assistant gesture, which carry the assist
     * extra). A normal launcher tap must never bypass the lock screen,
     * so every non-assist intent clears both flags again.
     */
    private void applyLockScreenVisibility(Intent intent) {
        boolean assist = intent != null && (
                intent.getBooleanExtra(AssistantLaunch.EXTRA_ASSIST, false)
                        || Intent.ACTION_ASSIST.equals(intent.getAction())
                        || Intent.ACTION_VOICE_COMMAND.equals(intent.getAction()));
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(assist);
            setTurnScreenOn(assist);
        }
    }
}
