package app.lydia.assistant;

import android.content.Intent;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.os.Bundle;
import com.getcapacitor.CapConfig;

public class AssistantPanelActivity extends MainActivity {
    /**
     * Power-button hold / default-assistant gesture: enter Control mode
     * (always-listening call over the current app, with the edge glow)
     * instead of a typing panel.
     */
    private static boolean isAssist(Intent intent) {
        if (intent == null) return false;
        String action = intent.getAction();
        return Intent.ACTION_ASSIST.equals(action)
                || Intent.ACTION_VOICE_COMMAND.equals(action)
                || intent.getBooleanExtra(AssistantLaunch.EXTRA_ASSIST, false);
    }

    private void enterControlMode() {
        try {
            startActivity(CallActivity.intent(this, "local"));
            finish();
        } catch (RuntimeException ignored) {
            // Background-launch restrictions: leave the panel up as fallback.
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (isAssist(intent)) {
            enterControlMode();
            return;
        }
        if (this instanceof VoicePanelActivity && bridge != null)
            bridge.getWebView().evaluateJavascript("window.dispatchEvent(new Event('lydia-listen'))", null);
    }

    @Override
    protected void onCreate(Bundle state) {
        // Keep the same localhost origin as the launcher so settings are shared.
        config = new CapConfig.Builder(this)
            .setStartPath(this instanceof VoicePanelActivity ? "/?panel=1&listen=1" : "/?panel=1")
            .setBackgroundColor("#00000000")
            .create();
        super.onCreate(state);
        getWindow().setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
        if (bridge != null) bridge.getWebView().setBackgroundColor(Color.TRANSPARENT);
        if (isAssist(getIntent())) enterControlMode();
    }
}
