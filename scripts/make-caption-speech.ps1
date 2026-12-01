# Speech with known words for check-live-captions-speech.cjs, made with Windows text to
# speech (System.Speech). Writes <name>.wav (16 kHz mono) and <name>.json: the script and when
# each word is spoken, in seconds from the start of the file.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/make-caption-speech.ps1 -OutDir <folder>
param([Parameter(Mandatory = $true)][string]$OutDir)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$scripts = [ordered]@{
  # The microphone: plain words, a day and date, a name and an amount.
  'speech-mic' = 'Thanks everyone for joining. The launch moves to Thursday the fourteenth. Maria will send the revised budget of forty two thousand dollars by Friday. Please read the design notes before our next meeting. If anything is blocking you, tell the team today so that we can plan around it. We will meet again next week at the same time.'
  # The call audio: other words, so it is plain which of the two the captions heard.
  'speech-call' = 'This is the other side of the call. The warehouse in Denver ships seven hundred orders every week. Daniel will confirm the delivery schedule on Monday morning. The new packaging arrives at the end of the month.'
}

foreach ($name in $scripts.Keys) {
  $text = $scripts[$name]
  $wav = Join-Path $OutDir "$name.wav"
  $synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
  try {
    $voice = $synth.GetInstalledVoices() | Where-Object { $_.Enabled -and $_.VoiceInfo.Culture.Name -like 'en-*' } | Select-Object -First 1
    if ($voice) { $synth.SelectVoice($voice.VoiceInfo.Name) }
    $synth.Rate = -1
    $format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
    $synth.SetOutputToWaveFile($wav, $format)
    $words = New-Object System.Collections.ArrayList
    $handler = { param($sender, $e) [void]$words.Add([ordered]@{ word = $e.Text; at = $e.AudioPosition.TotalSeconds }) }
    $synth.add_SpeakProgress($handler)
    $synth.Speak($text)
    $synth.SetOutputToNull()
    $info = [ordered]@{ text = $text; voice = $synth.Voice.Name; words = $words }
  } finally {
    $synth.Dispose()
  }
  $seconds = ((Get-Item $wav).Length - 44) / 32000
  $info.seconds = [math]::Round($seconds, 2)
  $info | ConvertTo-Json -Depth 4 | Set-Content -Path (Join-Path $OutDir "$name.json") -Encoding utf8
  Write-Output ("{0}: {1:N1} s, voice {2}" -f $name, $seconds, $info.voice)
}
