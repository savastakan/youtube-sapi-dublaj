// SAPI5 köprüsü: Chrome "native messaging" üzerinden gelen istekleri Windows'un klasik
// SAPI5 seslerine (System.Speech) okutur. İletiler: 4 baytlık uzunluk + UTF-8 JSON.
//
//   gelen : {type:"voices"} | {type:"speak", id, text, voice, rate(-10..10), volume(0..100)}
//           {type:"stop"} | {type:"pause"} | {type:"resume"}
//   giden : {type:"voices", voices:[{name, lang, gender}]}
//           {type:"tts", id, event:"start"|"end"|"interrupted"|"error", errorMessage}
using System;
using System.Collections.Generic;
using System.IO;
using System.Speech.Synthesis;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

internal static class Program
{
    private static readonly Stream Output = Console.OpenStandardOutput();
    private static readonly object OutputLock = new object();
    private static readonly object SynthLock = new object();
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    private static SpeechSynthesizer current;

    private static int Main()
    {
        Stream input = Console.OpenStandardInput();
        byte[] header = new byte[4];
        while (ReadFully(input, header, 4))
        {
            int length = BitConverter.ToInt32(header, 0);
            if (length <= 0 || length > 4 * 1024 * 1024) break;
            byte[] body = new byte[length];
            if (!ReadFully(input, body, length)) break;
            try
            {
                Handle(Json.Deserialize<Dictionary<string, object>>(Encoding.UTF8.GetString(body)));
            }
            catch (Exception ex)
            {
                Send(new Dictionary<string, object> { { "type", "error" }, { "message", ex.Message } });
            }
        }
        StopCurrent();
        return 0;
    }

    private static bool ReadFully(Stream stream, byte[] buffer, int count)
    {
        int offset = 0;
        while (offset < count)
        {
            int read = stream.Read(buffer, offset, count - offset);
            if (read <= 0) return false;
            offset += read;
        }
        return true;
    }

    private static void Send(Dictionary<string, object> message)
    {
        byte[] body = Encoding.UTF8.GetBytes(Json.Serialize(message));
        lock (OutputLock)
        {
            try
            {
                Output.Write(BitConverter.GetBytes(body.Length), 0, 4);
                Output.Write(body, 0, body.Length);
                Output.Flush();
            }
            catch (IOException)
            {
                // Chrome bağlantıyı kapatmış.
            }
        }
    }

    private static void SendTts(object id, string eventName, string errorMessage)
    {
        var message = new Dictionary<string, object> { { "type", "tts" }, { "id", id }, { "event", eventName } };
        if (errorMessage != null) message["errorMessage"] = errorMessage;
        Send(message);
    }

    private static object Get(Dictionary<string, object> message, string key)
    {
        object value;
        return message != null && message.TryGetValue(key, out value) ? value : null;
    }

    private static int ToInt(object value, int fallback, int min, int max)
    {
        int number = fallback;
        if (value != null)
        {
            try { number = (int)Math.Round(Convert.ToDouble(value)); }
            catch (Exception) { number = fallback; }
        }
        return Math.Max(min, Math.Min(max, number));
    }

    private static void Handle(Dictionary<string, object> message)
    {
        string type = Convert.ToString(Get(message, "type"));
        switch (type)
        {
            case "voices":
                SendVoices();
                break;
            case "speak":
                Speak(message);
                break;
            case "stop":
                StopCurrent();
                break;
            case "pause":
                lock (SynthLock)
                {
                    if (current != null && current.State == SynthesizerState.Speaking) current.Pause();
                }
                break;
            case "resume":
                lock (SynthLock)
                {
                    if (current != null && current.State == SynthesizerState.Paused) current.Resume();
                }
                break;
        }
    }

    private static void SendVoices()
    {
        var voices = new List<object>();
        using (var synth = new SpeechSynthesizer())
        {
            foreach (InstalledVoice voice in synth.GetInstalledVoices())
            {
                if (!voice.Enabled) continue;
                voices.Add(new Dictionary<string, object>
                {
                    { "name", voice.VoiceInfo.Name },
                    { "lang", voice.VoiceInfo.Culture.Name },
                    { "gender", voice.VoiceInfo.Gender.ToString() },
                });
            }
        }
        Send(new Dictionary<string, object> { { "type", "voices" }, { "voices", voices } });
    }

    private static void Speak(Dictionary<string, object> message)
    {
        StopCurrent();

        object id = Get(message, "id");
        string text = Convert.ToString(Get(message, "text"));
        string voiceName = Convert.ToString(Get(message, "voice"));
        var synth = new SpeechSynthesizer();
        try
        {
            if (!string.IsNullOrEmpty(voiceName)) synth.SelectVoice(voiceName);
            synth.Rate = ToInt(Get(message, "rate"), 0, -10, 10);
            synth.Volume = ToInt(Get(message, "volume"), 100, 0, 100);
            synth.SetOutputToDefaultAudioDevice();

            synth.SpeakStarted += delegate
            {
                bool mine;
                lock (SynthLock) { mine = current == synth; }
                if (mine) SendTts(id, "start", null);
            };
            synth.SpeakCompleted += delegate(object sender, SpeakCompletedEventArgs e)
            {
                bool mine;
                lock (SynthLock)
                {
                    mine = current == synth;
                    if (mine) current = null;
                }
                if (!mine) return; // StopCurrent zaten devraldı ve kapatacak
                if (e.Error != null) SendTts(id, "error", e.Error.Message);
                else SendTts(id, e.Cancelled ? "interrupted" : "end", null);
                // Kendi olayının içinde Dispose kilitlenebilir; başka iş parçacığında kapat.
                ThreadPool.QueueUserWorkItem(delegate { SafeDispose(synth); });
            };

            lock (SynthLock) { current = synth; }
            synth.SpeakAsync(text);
        }
        catch (Exception ex)
        {
            lock (SynthLock)
            {
                if (current == synth) current = null;
            }
            SafeDispose(synth);
            SendTts(id, "error", ex.Message);
        }
    }

    private static void StopCurrent()
    {
        SpeechSynthesizer synth;
        lock (SynthLock)
        {
            synth = current;
            current = null;
        }
        if (synth == null) return;
        try
        {
            if (synth.State == SynthesizerState.Paused) synth.Resume();
            synth.SpeakAsyncCancelAll();
        }
        catch (Exception)
        {
            // zaten kapanmış olabilir
        }
        SafeDispose(synth);
    }

    private static void SafeDispose(SpeechSynthesizer synth)
    {
        try { synth.Dispose(); }
        catch (Exception) { }
    }
}
