package app.lydia.assistant
class AssistantService : android.service.voice.VoiceInteractionService()
class AssistantSessionService : android.service.voice.VoiceInteractionSessionService() { override fun onNewSession(args: android.os.Bundle?) = object : android.service.voice.VoiceInteractionSession(this) {} }
class AssistantRecognitionService : android.speech.RecognitionService() { override fun onStartListening(i: android.content.Intent?, l: Callback?) {} override fun onCancel(l: Callback?) {} override fun onStopListening(l: Callback?) {} }
