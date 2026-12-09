# Live read-aloud during a meeting

Open **Reading aloud** on the call toolbar, put in your earbuds and confirm **Start reading**. Reading starts off for each call. When enabled, CoRuby reads each completed primary answer once and keeps listening for interruptions. A reconnect, streaming update or detailed follow-up does not replay an answer.

The speed slider changes playback from 0.5× to 2×. **Stop** holds your place, **Continue** resumes, and **Replay** restarts the latest primary answer. Hover or focus a control to see its configured shortcut. The defaults use Ctrl+Alt on Windows and Command+Option on macOS. Left and Right change speed, R replays, and Space on Windows or P on macOS stops or continues. The shortcuts are active while reading is enabled and can be changed in Settings.

## Audio capture and voices

Windows initially transcribes the selected output. When that output is the only enabled playback device, WASAPI can exclude CoRuby's process tree while preserving that capture scope. On a machine with several outputs, choose the meeting application in **Live audio → Interviewer source** to capture that application's process tree. The app picker explains that its audio can span devices. When isolation is unavailable, ordinary transcription can continue on the selected output.

macOS enables ScreenCaptureKit current-process audio exclusion when the call starts. On both platforms, CoRuby renders its narrator and the helper's received audio inside the native process on the selected output. The helper's WebView audio graph outputs silence. The interviewer and microphone remain separate inputs throughout the call. Wear earbuds to keep playback from reaching your microphone, and turn off computer sound sharing in the meeting app when sharing your screen.

Installed voices synthesize locally. A configured API server offers Deepgram voices when `DEEPGRAM_API_KEY` is present and Azure regional voices when both `COPILOT_AZURE_SPEECH_REGION` and `COPILOT_AZURE_SPEECH_KEY` are set. The picker identifies cloud voices and explains that choosing one sends the spoken answer text to the provider. The API returns mono PCM for native playback. [Deepgram voice catalog](https://developers.deepgram.com/guides/fundamentals/model-metadata) · [Azure Speech regional voices](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/rest-text-to-speech)

## Verification

On December 9, 2026, a Windows desktop fixture ran two overlapping speech cases through the live-call controls on **Speakers (Logi USB Headset)**. It used a separate interviewer process, a local recognizer with the competing sentences in its grammar, scripted AI responses and a LiveKit guest sending prerecorded helper speech. A separate endpoint meter detected playback on the headset before each interruption.

| Playback on the headset | Observed interviewer transcript |
| --- | --- |
| CoRuby was reading an answer | “How would you shard the ledger table?” appeared once. |
| The helper was speaking with read-aloud off | “How would you plan the next release?” appeared once. |

The only answer cards were the typed seed and the two interviewer questions. A second run kept all three Windows outputs enabled, selected the interviewer application and reproduced both results. Separate native tests detected the selected application's tone, excluded CoRuby's simultaneous tone and revoked capture when the application exited.

Stop, Continue, speed changes and Replay were exercised through the live controls and by delivering shortcut messages to the Windows handler. The headset meter reached its noise floor during Stop and rose again during Continue. Ending a call during Replay also silenced the output. The configured Deepgram service returned 104 voices across 15 locales and synthesized a test phrase. Azure catalog and synthesis requests were checked with a test transport.

Physical checks remain open for a listener hearing both simultaneous voices, a live helper on another device, acoustic leakage through the microphone, physical keyboard shortcuts, a mid-utterance headset unplug and a headset run with the signed macOS app.

The opt-in Windows tests take an explicit endpoint ID in `CORUBY_TEST_OUTPUT`. [Tone and route tests](../../apps/desktop/core/src/audio/process_loopback_tests.rs) · [Overlapping speech test](../../apps/desktop/core/src/audio/process_loopback_speech_tests.rs) · [Live-call UI tests](../../apps/desktop/tests/liveAnswerReading.test.tsx)
