package app.lydia.assistant;

import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(LocalModelPlugin.class);
        registerPlugin(DeviceTtsPlugin.class);
        registerPlugin(LocalTtsPlugin.class);
        registerPlugin(DeviceControlPlugin.class);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
    }
}
