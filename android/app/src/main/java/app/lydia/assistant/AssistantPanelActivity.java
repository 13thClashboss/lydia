package app.lydia.assistant;

import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.os.Bundle;
import com.getcapacitor.CapConfig;

public class AssistantPanelActivity extends MainActivity {
    @Override
    protected void onCreate(Bundle state) {
        // Keep the same localhost origin as the launcher so settings are shared.
        config = new CapConfig.Builder(this)
            .setStartPath("/?panel=1")
            .setBackgroundColor("#00000000")
            .create();
        super.onCreate(state);
        getWindow().setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
        if (bridge != null) bridge.getWebView().setBackgroundColor(Color.TRANSPARENT);
    }
}
