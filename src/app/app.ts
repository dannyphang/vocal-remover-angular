import { Component, ElementRef, ViewChild, signal, computed, effect, AfterViewInit, OnDestroy } from '@angular/core';

@Component({
  selector: 'app-root',
  imports: [],
  templateUrl: './app.html',
  styleUrl: './app.css'
})
export class App implements AfterViewInit, OnDestroy {
  // DOM References via ElementRef
  @ViewChild('fileInput') fileInputRef!: ElementRef<HTMLInputElement>;
  @ViewChild('playerVideo') videoRef!: ElementRef<HTMLVideoElement>;
  @ViewChild('canvas') canvasRef!: ElementRef<HTMLCanvasElement>;
  @ViewChild('aiAudioVocals') vocalsRef!: ElementRef<HTMLAudioElement>;
  @ViewChild('aiAudioInst') instRef!: ElementRef<HTMLAudioElement>;
  @ViewChild('splitSourceSelect') splitSourceRef!: ElementRef<HTMLSelectElement>;
  @ViewChild('apiTokenInput') apiTokenRef!: ElementRef<HTMLInputElement>;

  // Signal State Management
  audioContextInitialized = signal(false);
  isPlaying = signal(false);
  currentTrackIndex = signal(0);
  playbackMode = signal('original'); // 'original', 'karaoke'
  repeatMode = signal('none'); // 'none', 'one'
  isShuffle = signal(false);
  isMuted = signal(false);
  volume = signal(0.8);
  vizType = signal('bars'); // 'bars', 'wave', 'circle'
  isEnlarged = signal(false);

  // AI separation state signals
  selectedEngine = signal('local_demucs');
  apiToken = signal('');
  showTokenInput = computed(() => this.selectedEngine() === 'cloud_replicate');
  apiTokenPlaceholder = computed(() => 'Enter Replicate API Token (starts with r8_)');
  apiTokenTitle = computed(() => 'Required for Replicate (starts with r8_). Generous free credits on signup!');

  playlist = signal<any[]>([]);

  progress = signal(0);
  currentTimeLabel = signal('0:00');
  durationTimeLabel = signal('0:00');

  // Derived computed state
  currentTrack = computed(() => this.playlist().length > 0 ? this.playlist()[this.currentTrackIndex()] : null);
  displayTitle = computed(() => this.currentTrack() ? this.currentTrack().name : 'No Song Loaded');
  displayStatus = computed(() => {
    const track = this.currentTrack();
    if (!track) {
      return 'Please upload an audio or video file';
    }

    // 1. If the music is currently in the middle of splitting
    if (this.showProgressBar()) {
      return 'AI Splitting in progress... Please wait.';
    }

    // 2. If the music has successfully been split
    if (track.hasAI) {
      return 'isSplitted';
    }

    // 3. Default message if not split and not splitting
    return 'Ready to split';
  });

  // Computed icon for the play/pause state change loop
  playPauseIcon = computed(() => this.isPlaying() ? 'pause' : 'play');

  volumeIcon = computed(() => {
    const vol = this.volume();
    if (vol === 0 || this.isMuted()) return 'volume-x';
    if (vol < 0.4) return 'volume-1';
    return 'volume-2';
  });

  isSplitBtnDisabled = computed(() => {
    if (this.playlist().length === 0) return true;
    const track = this.currentTrack();
    return track && track.hasAI;
  });

  splitBtnText = computed(() => {
    if (this.playlist().length === 0) return 'Upload song to split';
    return 'Split Song with AI';
  });

  // AI Cloud separation visual progress states
  showProgressBar = signal(false);
  progressFillWidth = signal('10%');
  progressStatusText = signal('Uploading...');
  progressColor = signal('var(--primary)');

  // Web Audio Variables
  private audioCtx: AudioContext | null = null;
  private sourceNode: MediaElementAudioSourceNode | null = null;
  private directGainNode: GainNode | null = null;
  private localDspGain: GainNode | null = null;

  private leftLowPass: BiquadFilterNode | null = null;
  private rightLowPass: BiquadFilterNode | null = null;
  private leftHighPass: BiquadFilterNode | null = null;
  private rightHighPass: BiquadFilterNode | null = null;

  private leftDirectGain: GainNode | null = null;
  private rightDirectGain: GainNode | null = null;
  private leftCrossGain: GainNode | null = null;
  private rightCrossGain: GainNode | null = null;

  private aiVocalsSource: MediaElementAudioSourceNode | null = null;
  private aiInstSource: MediaElementAudioSourceNode | null = null;
  private aiVocalsGain: GainNode | null = null;
  private aiInstGain: GainNode | null = null;

  private analyser: AnalyserNode | null = null;
  private bufferLength = 0;
  private dataArray: any = new Uint8Array();
  private animationFrameId = 0;

  constructor() {
    // Automatically trigger Lucide icons update on state changes
    effect(() => {
      this.playlist();
      this.currentTrackIndex();
      this.playbackMode();
      this.repeatMode();
      this.isPlaying();
      this.playPauseIcon();
      this.isShuffle();
      this.isMuted();
      this.volumeIcon();
      this.showTokenInput();
      this.triggerLucideRefresh();
    });
  }

  ngAfterViewInit() {
    this.triggerLucideRefresh();

    // Bind video ended listener
    const video = this.videoRef.nativeElement;
    video.addEventListener('timeupdate', () => this.onTimeUpdate());
    video.addEventListener('ended', () => this.onEnded());
    video.addEventListener('play', () => this.onPlay());
    video.addEventListener('pause', () => this.onPause());

    this.resizeCanvas();
    window.addEventListener('resize', () => this.resizeCanvas());
    this.drawVisualizer();
  }

  ngOnDestroy() {
    cancelAnimationFrame(this.animationFrameId);
    if (this.audioCtx) {
      this.audioCtx.close();
    }
  }

  // --- Audio Engine Core ---

  private initAudio() {
    if (this.audioContextInitialized()) return;

    const video = this.videoRef.nativeElement;
    const vocals = this.vocalsRef.nativeElement;
    const inst = this.instRef.nativeElement;

    this.audioCtx = new (window.AudioContext || (window as any).webkitAudioContext)();

    this.sourceNode = this.audioCtx.createMediaElementSource(video);
    this.aiVocalsSource = this.audioCtx.createMediaElementSource(vocals);
    this.aiInstSource = this.audioCtx.createMediaElementSource(inst);

    this.analyser = this.audioCtx.createAnalyser();
    this.analyser.fftSize = 512;
    this.bufferLength = this.analyser.frequencyBinCount;
    this.dataArray = new Uint8Array(this.bufferLength);

    // 1. Direct path
    this.directGainNode = this.audioCtx.createGain();
    this.sourceNode.connect(this.directGainNode);
    this.directGainNode.connect(this.analyser);

    // 2. Local DSP Path
    const splitter = this.audioCtx.createChannelSplitter(2);
    const dspMerger = this.audioCtx.createChannelMerger(2);

    this.leftLowPass = this.audioCtx.createBiquadFilter();
    this.leftLowPass.type = 'lowpass';
    this.leftLowPass.frequency.value = 120;

    this.rightLowPass = this.audioCtx.createBiquadFilter();
    this.rightLowPass.type = 'lowpass';
    this.rightLowPass.frequency.value = 120;

    this.leftHighPass = this.audioCtx.createBiquadFilter();
    this.leftHighPass.type = 'highpass';
    this.leftHighPass.frequency.value = 120;

    this.rightHighPass = this.audioCtx.createBiquadFilter();
    this.rightHighPass.type = 'highpass';
    this.rightHighPass.frequency.value = 120;

    this.leftDirectGain = this.audioCtx.createGain();
    this.leftDirectGain.gain.value = 1.0;
    this.rightCrossGain = this.audioCtx.createGain();
    this.rightCrossGain.gain.value = -1.0;

    this.rightDirectGain = this.audioCtx.createGain();
    this.rightDirectGain.gain.value = 1.0;
    this.leftCrossGain = this.audioCtx.createGain();
    this.leftCrossGain.gain.value = -1.0;

    this.sourceNode.connect(splitter);
    splitter.connect(this.leftLowPass, 0);
    splitter.connect(this.leftHighPass, 0);
    splitter.connect(this.rightLowPass, 1);
    splitter.connect(this.rightHighPass, 1);

    this.leftLowPass.connect(dspMerger, 0, 0);
    this.rightLowPass.connect(dspMerger, 0, 1);

    this.leftHighPass.connect(this.leftDirectGain);
    this.leftHighPass.connect(this.leftCrossGain);
    this.rightHighPass.connect(this.rightDirectGain);
    this.rightHighPass.connect(this.rightCrossGain);

    this.leftDirectGain.connect(dspMerger, 0, 0);
    this.rightCrossGain.connect(dspMerger, 0, 0);
    this.rightDirectGain.connect(dspMerger, 0, 1);
    this.leftCrossGain.connect(dspMerger, 0, 1);

    this.localDspGain = this.audioCtx.createGain();
    dspMerger.connect(this.localDspGain);
    this.localDspGain.connect(this.analyser);

    // 3. AI Stems path
    this.aiVocalsGain = this.audioCtx.createGain();
    this.aiInstGain = this.audioCtx.createGain();

    this.aiVocalsSource.connect(this.aiVocalsGain);
    this.aiInstSource.connect(this.aiInstGain);

    this.aiVocalsGain.connect(this.analyser);
    this.aiInstGain.connect(this.analyser);

    this.analyser.connect(this.audioCtx.destination);

    this.audioContextInitialized.set(true);
    this.updateDSPGains();
  }

  private rampTo(node: GainNode | null, value: number, duration = 0.05) {
    if (!node || !this.audioCtx) return;
    const time = this.audioCtx.currentTime;
    node.gain.setValueAtTime(node.gain.value, time);
    node.gain.linearRampToValueAtTime(value, time + duration);
  }

  private updateDSPGains() {
    if (!this.audioContextInitialized()) return;
    if (this.playlist().length === 0) return;

    const track = this.currentTrack();
    const hasAI = track && track.hasAI;
    const vol = this.volume();

    const video = this.videoRef.nativeElement;
    const vocals = this.vocalsRef.nativeElement;
    const inst = this.instRef.nativeElement;

    video.volume = this.isMuted() ? 0.0 : vol;
    vocals.volume = this.isMuted() ? 0.0 : vol;
    inst.volume = this.isMuted() ? 0.0 : vol;

    // Reset master gains smoothly
    this.rampTo(this.directGainNode, 0.0);
    this.rampTo(this.localDspGain, 0.0);
    this.rampTo(this.aiVocalsGain, 0.0);
    this.rampTo(this.aiInstGain, 0.0);

    if (this.playbackMode() === 'original') {
      this.rampTo(this.directGainNode, 1.0);
      if (hasAI) {
        vocals.pause();
        inst.pause();
      }
    } else if (this.playbackMode() === 'karaoke') {
      if (hasAI) {
        this.rampTo(this.aiInstGain, 1.0);
        if (this.isPlaying()) {
          vocals.play().catch(e => { });
          inst.play().catch(e => { });
        }
      } else {
        this.rampTo(this.localDspGain, 1.0);
      }
    }
  }

  // --- Playlist & Track Actions ---

  selectTrack(index: number) {
    if (this.playlist().length === 0) return;
    if (index < 0 || index >= this.playlist().length) return;

    const wasPlaying = this.isPlaying();
    this.pauseMedia();

    this.currentTrackIndex.set(index);
    const track = this.playlist()[index];

    const video = this.videoRef.nativeElement;
    const vocals = this.vocalsRef.nativeElement;
    const inst = this.instRef.nativeElement;

    video.src = track.url;
    video.load();

    if (track.hasAI) {
      vocals.src = track.aiVocalsUrl;
      inst.src = track.aiInstUrl;
      vocals.load();
      inst.load();
    } else {
      vocals.src = '';
      inst.src = '';
    }

    if (wasPlaying) {
      this.playMedia();
    } else {
      this.progress.set(0);
      this.currentTimeLabel.set('0:00');
    }
  }

  playMedia() {
    if (this.playlist().length === 0) return;
    this.initAudio();

    if (this.audioCtx && this.audioCtx.state === 'suspended') {
      this.audioCtx.resume();
    }

    const video = this.videoRef.nativeElement;
    const vocals = this.vocalsRef.nativeElement;
    const inst = this.instRef.nativeElement;

    const track = this.currentTrack();
    if (track && track.hasAI && this.playbackMode() !== 'original') {
      vocals.play().catch(e => { });
      inst.play().catch(e => { });
    }

    video.play().catch(e => { });
    this.isPlaying.set(true);
    this.updateDSPGains();
    this.triggerLucideRefresh();
  }

  pauseMedia() {
    if (this.playlist().length === 0) return;

    this.vocalsRef.nativeElement.pause();
    this.instRef.nativeElement.pause();
    this.videoRef.nativeElement.pause();
    this.isPlaying.set(false);
    this.triggerLucideRefresh();
  }

  togglePlay() {
    if (this.playlist().length === 0) return;
    if (this.isPlaying()) {
      this.pauseMedia();
    } else {
      this.playMedia();
    }
  }

  skipNext() {
    if (this.playlist().length === 0) return;
    let nextIndex = this.currentTrackIndex() + 1;
    if (this.isShuffle()) {
      nextIndex = Math.floor(Math.random() * this.playlist().length);
    } else if (nextIndex >= this.playlist().length) {
      nextIndex = 0;
    }
    this.selectTrack(nextIndex);
  }

  skipPrev() {
    if (this.playlist().length === 0) return;
    let prevIndex = this.currentTrackIndex() - 1;
    if (prevIndex < 0) {
      prevIndex = this.playlist().length - 1;
    }
    this.selectTrack(prevIndex);
  }

  toggleShuffle() {
    this.isShuffle.update(val => !val);
  }

  toggleRepeat() {
    const nextMode = this.repeatMode() === 'one' ? 'none' : 'one';
    this.repeatMode.set(nextMode);
  }

  toggleMute() {
    this.isMuted.update(val => !val);
    const muted = this.isMuted();

    this.videoRef.nativeElement.muted = muted;
    this.vocalsRef.nativeElement.muted = muted;
    this.instRef.nativeElement.muted = muted;

    this.updateDSPGains();
  }

  // --- Dynamic Slider Controls ---

  onProgressChange(e: Event) {
    if (this.playlist().length === 0) return;
    const slider = e.target as HTMLInputElement;
    const percent = parseFloat(slider.value);

    const video = this.videoRef.nativeElement;
    const seekTime = (percent / 100) * video.duration;
    video.currentTime = seekTime;

    const track = this.currentTrack();
    if (track && track.hasAI) {
      this.vocalsRef.nativeElement.currentTime = seekTime;
      this.instRef.nativeElement.currentTime = seekTime;
    }
  }

  onVolumeChange(e: Event) {
    const slider = e.target as HTMLInputElement;
    const vol = parseFloat(slider.value) / 100;
    this.volume.set(vol);
    this.updateDSPGains();
  }

  setPlaybackMode(mode: string) {
    this.playbackMode.set(mode);
    this.updateDSPGains();
  }

  togglePlaybackMode() {
    const nextMode = this.playbackMode() === 'original' ? 'karaoke' : 'original';
    this.setPlaybackMode(nextMode);
    this.triggerLucideRefresh();
  }

  setVizType(viz: string) {
    this.vizType.set(viz);
  }

  toggleTheaterMode() {
    this.isEnlarged.update(val => !val);
    setTimeout(() => this.resizeCanvas(), 50);
  }

  // --- DOM / Interaction Helpers ---

  triggerFileInput() {
    this.fileInputRef.nativeElement.click();
  }

  onFileSelected(e: Event) {
    const input = e.target as HTMLInputElement;
    if (input.files && input.files.length > 0) {
      this.processUploadedFile(input.files[0]);
    }
  }

  onDragOver(e: DragEvent) {
    e.preventDefault();
    const zone = document.getElementById('upload-zone');
    if (zone) zone.style.borderColor = 'var(--primary)';
  }

  onDragLeave() {
    const zone = document.getElementById('upload-zone');
    if (zone) zone.style.borderColor = 'rgba(255, 255, 255, 0.1)';
  }

  onDrop(e: DragEvent) {
    e.preventDefault();
    this.onDragLeave();
    if (e.dataTransfer && e.dataTransfer.files.length > 0) {
      this.processUploadedFile(e.dataTransfer.files[0]);
    }
  }

  private processUploadedFile(file: File) {
    const isVideo = file.type.startsWith('video/');
    const fileURL = URL.createObjectURL(file);

    const newTrack = {
      id: `custom-${Date.now()}`,
      name: file.name.replace(/\.[^/.]+$/, ""),
      duration: '--:--',
      url: fileURL,
      isVid: isVideo,
      isCustom: true,
      file: file
    };

    const currentList = [...this.playlist(), newTrack];
    this.playlist.set(currentList);
    this.currentTrackIndex.set(currentList.length - 1);

    // Extract exact track duration
    const tempMedia = document.createElement(isVideo ? 'video' : 'audio');
    tempMedia.src = fileURL;
    tempMedia.addEventListener('loadedmetadata', () => {
      newTrack.duration = this.formatTime(tempMedia.duration);
      this.playlist.set([...currentList]);
    });

    this.selectTrack(this.currentTrackIndex());
    // Auto API-call/Auto playback logic removed here to ensure separation is fully manual.
  }

  private formatTime(seconds: number): string {
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m}:${s < 10 ? '0' : ''}${s}`;
  }

  onSplitSourceChange(e: Event) {
    const select = e.target as HTMLSelectElement;
    this.selectedEngine.set(select.value);
  }

  // --- Dynamic AI Separation API Delegation ---

  async runAISeparation() {
    if (this.playlist().length === 0) return;
    const track = this.currentTrack();
    if (!track || !track.file) return;

    const file = track.file;
    const selectedEngine = this.splitSourceRef.nativeElement.value;
    const apiToken = this.apiTokenRef.nativeElement.value.trim();

    if (selectedEngine === 'cloud_replicate' && !apiToken) {
      alert("Please enter a valid Replicate API Token (starts with r8_) to run studio-quality separation!");
      return;
    }

    this.showProgressBar.set(true);
    this.progressFillWidth.set('10%');
    this.progressColor.set('var(--primary)');

    if (selectedEngine === 'cloud_hf') {
      // client-side Hugging Face API call
      this.progressStatusText.set('Uploading to HF GPU Queue...');
      try {
        const spaceUrl = `https://mohamedrashad-audio-separator.hf.space`;
        const formData = new FormData();
        formData.append('files', file);

        const uploadHeaders: any = {};
        if (apiToken) {
          uploadHeaders['Authorization'] = `Bearer ${apiToken}`;
        }

        const uploadRes = await fetch(`${spaceUrl}/upload`, {
          method: 'POST',
          headers: uploadHeaders,
          body: formData
        });

        if (!uploadRes.ok) throw new Error("Cloud upload failed.");

        const uploadData = await uploadRes.json();
        const uploadedFilePath = uploadData[0];

        this.progressFillWidth.set('45%');
        this.progressStatusText.set('Separation split in progress on GPU...');

        const predictHeaders: any = { 'Content-Type': 'application/json' };
        if (apiToken) {
          predictHeaders['Authorization'] = `Bearer ${apiToken}`;
        }

        const predictRes = await fetch(`${spaceUrl}/api/predict`, {
          method: 'POST',
          headers: predictHeaders,
          body: JSON.stringify({
            data: [{ name: uploadedFilePath, data: null, is_file: true }]
          })
        });

        if (!predictRes.ok) throw new Error("AI split process timed out.");

        const predictData = await predictRes.json();
        const vocalsPath = predictData.data[0].name || predictData.data[0];
        const instPath = predictData.data[1].name || predictData.data[1];

        this.progressFillWidth.set('75%');
        this.progressStatusText.set('Downloading isolated stems...');

        const vocalsBlob = await fetch(`${spaceUrl}/file=${vocalsPath}`).then(r => r.blob());
        const instBlob = await fetch(`${spaceUrl}/file=${instPath}`).then(r => r.blob());

        track.aiVocalsUrl = URL.createObjectURL(vocalsBlob);
        track.aiInstUrl = URL.createObjectURL(instBlob);
        track.hasAI = true;

        this.progressFillWidth.set('100%');
        this.progressStatusText.set('AI Cloud Stems Loaded!');

        this.selectTrack(this.currentTrackIndex());
        setTimeout(() => this.playMedia(), 150);

        setTimeout(() => {
          this.showProgressBar.set(false);
        }, 3000);

      } catch (error: any) {
        console.error(error);
        this.progressFillWidth.set('100%');
        this.progressColor.set('var(--accent)');
        this.progressStatusText.set('Cloud Queue Congested');
        setTimeout(() => {
          this.showProgressBar.set(false);
          alert("Hugging Face API failed. Please try Local AI or local DSP.");
        }, 3000);
      }
    } else {
      // Server-side Local or Replicate split
      this.progressStatusText.set(selectedEngine === 'cloud_replicate'
        ? 'Uploading to Replicate AI Cloud...'
        : 'Uploading to Local Processor...'
      );

      try {
        const formData = new FormData();
        formData.append('file', file);
        formData.append('engine', selectedEngine);
        formData.append('token', apiToken);

        if (selectedEngine === 'cloud_replicate') {
          this.progressFillWidth.set('35%');
          this.progressStatusText.set('Separating on high-speed NVIDIA Cloud GPUs (HTDemucs)...');
        } else {
          this.progressFillWidth.set('30%');
          this.progressStatusText.set('Splitting stems locally with Neural Networks...');
        }

        const response = await fetch('http://localhost:8000/api/separate', {
          method: 'POST',
          body: formData
        });

        if (!response.ok) throw new Error("Server communication failed.");

        const result = await response.json();

        if (result.status === 'success') {
          this.progressFillWidth.set('85%');
          this.progressStatusText.set('Loading custom WAV stems...');

          const vocalsBlob = await fetch(result.vocals).then(r => r.blob());
          const instBlob = await fetch(result.instrumental).then(r => r.blob());

          track.aiVocalsUrl = URL.createObjectURL(vocalsBlob);
          track.aiInstUrl = URL.createObjectURL(instBlob);
          track.hasAI = true;

          this.progressFillWidth.set('100%');
          this.progressStatusText.set(selectedEngine === 'cloud_replicate'
            ? 'HTDemucs Studio Stems Loaded!'
            : 'Local Demucs AI Stems Loaded!'
          );

          this.selectTrack(this.currentTrackIndex());
          setTimeout(() => this.playMedia(), 150);

          setTimeout(() => {
            this.showProgressBar.set(false);
          }, 3000);

        } else {
          throw new Error(result.message || "Separation process failed.");
        }

      } catch (error: any) {
        console.error(error);
        this.progressFillWidth.set('100%');
        this.progressColor.set('var(--accent)');
        this.progressStatusText.set('Separation Process Failed');
        setTimeout(() => {
          this.showProgressBar.set(false);
          alert("Separation Failed: " + error.message);
        }, 3000);
      }
    }
  }

  // --- HTML5 Audio View Events ---

  private onTimeUpdate() {
    const video = this.videoRef.nativeElement;
    if (this.playlist().length === 0 || isNaN(video.duration)) return;

    const current = video.currentTime;
    const duration = video.duration;

    this.progress.set((current / duration) * 100);
    this.currentTimeLabel.set(this.formatTime(current));
    this.durationTimeLabel.set(this.formatTime(duration));

    // Stems drift-guard synchronization check
    const track = this.currentTrack();
    if (track && track.hasAI && this.isPlaying()) {
      const vocals = this.vocalsRef.nativeElement;
      const inst = this.instRef.nativeElement;
      const threshold = 0.25;

      if (Math.abs(vocals.currentTime - current) > threshold) {
        vocals.currentTime = current;
      }
      if (Math.abs(inst.currentTime - current) > threshold) {
        inst.currentTime = current;
      }
    }
  }

  private onEnded() {
    if (this.playlist().length === 0) return;
    if (this.repeatMode() === 'one') {
      const video = this.videoRef.nativeElement;
      video.currentTime = 0;
      video.play().catch(e => { });
    } else {
      this.skipNext();
    }
  }

  private onPlay() {
    if (this.playlist().length === 0) return;
    const track = this.currentTrack();
    if (track && track.hasAI && this.playbackMode() !== 'original') {
      this.vocalsRef.nativeElement.play().catch(e => { });
      this.instRef.nativeElement.play().catch(e => { });
    }
    this.isPlaying.set(true);
    this.updateDSPGains();
  }

  private onPause() {
    if (this.playlist().length === 0) return;
    this.vocalsRef.nativeElement.pause();
    this.instRef.nativeElement.pause();
    this.isPlaying.set(false);
  }

  // --- 60fps Canvas Audio Visualizer ---

  private resizeCanvas() {
    const canvas = this.canvasRef.nativeElement;
    canvas.width = canvas.clientWidth * window.devicePixelRatio;
    canvas.height = canvas.clientHeight * window.devicePixelRatio;
  }

  private drawVisualizer() {
    this.animationFrameId = requestAnimationFrame(() => this.drawVisualizer());

    const canvas = this.canvasRef.nativeElement;
    const ctx = this.canvasCtx;
    const width = canvas.width;
    const height = canvas.height;

    ctx.fillStyle = 'rgba(7, 7, 12, 0.22)';
    ctx.fillRect(0, 0, width, height);

    if (!this.audioContextInitialized() || !this.isPlaying() || this.playlist().length === 0) {
      this.drawIdleState(width, height);
      return;
    }

    if (this.vizType() === 'bars') {
      this.analyser!.getByteFrequencyData(this.dataArray);
      this.drawFrequencyBars(width, height);
    } else if (this.vizType() === 'wave') {
      this.analyser!.getByteTimeDomainData(this.dataArray);
      this.drawOscilloscopeWave(width, height);
    } else {
      this.analyser!.getByteFrequencyData(this.dataArray);
      this.drawCircularScope(width, height);
    }
  }

  private drawIdleState(width: number, height: number) {
    const ctx = this.canvasCtx;
    ctx.strokeStyle = 'rgba(0, 240, 255, 0.15)';
    ctx.lineWidth = 2;
    ctx.beginPath();

    const time = Date.now() * 0.003;
    const centerY = height / 2;

    for (let x = 0; x < width; x++) {
      const sine = Math.sin(x * 0.005 + time) * 15 * Math.sin(x * 0.001);
      if (x === 0) {
        ctx.moveTo(x, centerY + sine);
      } else {
        ctx.lineTo(x, centerY + sine);
      }
    }
    ctx.stroke();
  }

  private drawFrequencyBars(width: number, height: number) {
    const ctx = this.canvasCtx;
    const barWidth = (width / this.bufferLength) * 1.5;
    let x = 0;

    for (let i = 0; i < this.bufferLength; i++) {
      const amplitude = this.dataArray[i];
      const barHeight = (amplitude / 255) * height * 0.75;

      const r = Math.floor(255 * (i / this.bufferLength));
      const g = Math.floor(240 * (1 - i / this.bufferLength));
      const b = 255;

      ctx.shadowBlur = 12;
      ctx.shadowColor = `rgba(${r}, ${g}, ${b}, 0.55)`;

      const gradient = ctx.createLinearGradient(x, height, x, height - barHeight);
      gradient.addColorStop(0, `rgba(189, 0, 255, 0.05)`);
      gradient.addColorStop(0.5, `rgba(${r}, ${g}, ${b}, 0.6)`);
      gradient.addColorStop(1, `rgba(0, 240, 255, 0.95)`);

      ctx.fillStyle = gradient;
      ctx.beginPath();
      ctx.roundRect(x, height - barHeight, barWidth - 2, barHeight, 4);
      ctx.fill();

      x += barWidth;
    }
    ctx.shadowBlur = 0;
  }

  private drawOscilloscopeWave(width: number, height: number) {
    const ctx = this.canvasCtx;
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = 'var(--primary)';
    ctx.shadowBlur = 15;
    ctx.shadowColor = 'rgba(0, 240, 255, 0.85)';

    ctx.beginPath();
    const sliceWidth = width / this.bufferLength;
    let x = 0;

    for (let i = 0; i < this.bufferLength; i++) {
      const v = this.dataArray[i] / 128.0;
      const y = v * (height / 2);

      if (i === 0) {
        ctx.moveTo(x, y);
      } else {
        ctx.lineTo(x, y);
      }
      x += sliceWidth;
    }

    ctx.lineTo(width, height / 2);
    ctx.stroke();

    ctx.shadowBlur = 4;
    ctx.shadowColor = 'rgba(189, 0, 255, 0.5)';
    ctx.strokeStyle = 'var(--secondary)';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.shadowBlur = 0;
  }

  private drawCircularScope(width: number, height: number) {
    const ctx = this.canvasCtx;
    const centerX = width / 2;
    const centerY = height / 2;
    const baseRadius = Math.min(width, height) * 0.28;

    ctx.shadowBlur = 20;
    ctx.shadowColor = 'rgba(255, 0, 127, 0.8)';
    ctx.strokeStyle = 'var(--accent)';
    ctx.lineWidth = 3;

    ctx.beginPath();
    for (let i = 0; i < this.bufferLength; i++) {
      const angle = (i / this.bufferLength) * Math.PI * 2;
      const amplitude = this.dataArray[i] / 255.0;
      const offset = amplitude * 55;
      const r = baseRadius + offset;

      const x = centerX + Math.cos(angle) * r;
      const y = centerY + Math.sin(angle) * r;

      if (i === 0) {
        ctx.moveTo(x, y);
      } else {
        ctx.lineTo(x, y);
      }
    }
    ctx.closePath();
    ctx.stroke();

    // inner ring
    ctx.shadowBlur = 8;
    ctx.shadowColor = 'rgba(0, 240, 255, 0.6)';
    ctx.strokeStyle = 'var(--primary)';
    ctx.lineWidth = 1.5;

    ctx.beginPath();
    for (let i = 0; i < this.bufferLength; i++) {
      const angle = (i / this.bufferLength) * Math.PI * 2;
      const amplitude = this.dataArray[i] / 255.0;
      const offset = amplitude * 25;
      const r = baseRadius - 15 + offset;
      const x = centerX + Math.cos(angle) * r;
      const y = centerY + Math.sin(angle) * r;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.stroke();

    ctx.shadowBlur = 0;
  }

  private triggerLucideRefresh() {
    setTimeout(() => {
      const luc = (window as any).lucide;
      if (luc) {
        luc.createIcons();
      }
    }, 50);
  }

  private get canvasCtx(): CanvasRenderingContext2D {
    return this.canvasRef.nativeElement.getContext('2d')!;
  }
}