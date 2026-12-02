# Windows text to speech for make-caption-speech.cjs (which holds the words): one text, spoken
# by System.Speech into <OutDir>\<Name>.wav (16 kHz mono), with <OutDir>\<Name>.json saying when
# each word is spoken, in seconds from the start of the file. Shared by the macOS and Windows
# apps: keep the two copies identical.
param(
  [Parameter(Mandatory = $true)][string]$OutDir,
  [Parameter(Mandatory = $true)][string]$Name,
  [Parameter(Mandatory = $true)][string]$Text
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$wav = Join-Path $OutDir "$Name.wav"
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
  $synth.Speak($Text)
  $synth.SetOutputToNull()
  $info = [ordered]@{ text = $Text; voice = $synth.Voice.Name; timing = 'spoken'; words = $words }
} finally {
  $synth.Dispose()
}
$info.seconds = [math]::Round(((Get-Item $wav).Length - 44) / 32000, 2)
$info | ConvertTo-Json -Depth 4 | Set-Content -Path (Join-Path $OutDir "$Name.json") -Encoding utf8
Write-Output ("{0}: {1:N1} s, voice {2}" -f $Name, $info.seconds, $info.voice)
