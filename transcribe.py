import sys
import json
import os
try:
    from faster_whisper import WhisperModel
except ImportError:
    print(json.dumps({"status": "error", "error": "faster-whisper not installed"}))
    sys.exit(1)

def transcribe(audio_path):
    model = WhisperModel("small", device="cpu", compute_type="int8")
    segments, info = model.transcribe(audio_path, beam_size=5)
    
    lrc_lines = []
    for segment in segments:
        m = int(segment.start // 60)
        s = segment.start % 60
        time_str = f"[{m:02d}:{s:05.2f}]"
        lrc_lines.append(f"{time_str}{segment.text}")
    
    return "\n".join(lrc_lines)

if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit(1)
    file_path = sys.argv[1]
    if not os.path.exists(file_path):
        print(json.dumps({"status": "error", "error": "File not found"}))
        sys.exit(1)
        
    try:
        lyrics = transcribe(file_path)
        print(json.dumps({"status": "success", "syncedLyrics": lyrics}))
    except Exception as e:
        print(json.dumps({"status": "error", "error": str(e)}))
