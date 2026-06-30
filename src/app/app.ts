import { Component, ElementRef, ViewChild, signal, computed, effect, AfterViewInit, OnDestroy, HostListener } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { DragDropModule, CdkDragDrop, moveItemInArray } from '@angular/cdk/drag-drop';
// @ts-ignore
import PitchShift from 'soundbank-pitch-shift';

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [CommonModule, FormsModule, DragDropModule],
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
  @ViewChild('safariSourceFolder') safariSourceFolder!: ElementRef<HTMLInputElement>;
  @ViewChild('safariOutputFolder') safariOutputFolder!: ElementRef<HTMLInputElement>;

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
  sourceDirHandle = signal<any>(null);
  outputDirHandle = signal<any>(null);
  safariSourceFiles = signal<File[]>([]);
  safariOutputFiles = signal<File[]>([]);

  isLibraryExpanded = signal(false);

  // Settings State
  showSettings = signal(false);
  backendUrl = signal(window.location.port === '4200' ? 'http://localhost:8000' : '');

  // AI separation state signals
  selectedEngine = signal('local_demucs');
  apiToken = signal('');
  showTokenInput = computed(() => this.selectedEngine() === 'cloud_replicate');
  apiTokenPlaceholder = computed(() => 'Enter Replicate API Token (starts with r8_)');
  apiTokenTitle = computed(() => 'Required for Replicate (starts with r8_). Generous free credits on signup!');

  localLibrary = signal<any[]>([]);
  playQueue = signal<any[]>([]);

  searchQuery = signal<string>('');
  filteredLocalLibrary = computed(() => {
    const query = this.searchQuery().toLowerCase();
    if (!query) return this.localLibrary();
    return this.localLibrary().filter(track => track.name.toLowerCase().includes(query));
  });

  displayLimit: number = 30;
  libraryDisplayLimit = signal<number>(this.displayLimit);
  displayedLocalLibrary = computed(() => {
    return this.filteredLocalLibrary().slice(0, this.libraryDisplayLimit());
  });

  progress = signal(0);
  currentTimeLabel = signal('0:00');
  durationTimeLabel = signal('0:00');

  // Lyrics State
  lyrics = signal<{time: number, text: string}[]>([]);
  currentLyricIndex = signal<number>(-1);
  showLyrics = signal<boolean>(false);
  isTranscribing = signal<boolean>(false);
  subtitleMode = signal<boolean>(false);
  
  isEditingLyrics = signal<boolean>(false);
  rawLrcText = signal<string>('');

  // Premium Audio Features
  pitchOffset = signal<number>(0); // -12 to +12 semitones

  // Derived computed state
  currentTrack = computed(() => this.playQueue().length > 0 ? this.playQueue()[this.currentTrackIndex()] : null);
  displayTitle = computed(() => this.currentTrack() ? this.currentTrack().name : 'No Song Loaded');

  // Dynamic Artist Text Mapping based on Splitting State
  displayArtist = computed(() => {
    const track = this.currentTrack();
    if (!track) {
      return 'Please upload an audio or video file';
    }

    // 1. If the music is currently splitting
    if (this.showProgressBar()) {
      return 'AI Splitting in progress... Please wait.';
    }

    // 2. If the music has successfully been split
    if (track.hasAI) {
      return `${track.artist} (AI Separated)`;
    }

    // 3. Default message if not split and not splitting
    return `${track.artist} (Ready to split)`;
  });

  volumeIcon = computed(() => {
    const vol = this.volume();
    if (vol === 0 || this.isMuted()) return 'volume-x';
    if (vol < 0.4) return 'volume-1';
    return 'volume-2';
  });

  isSplitBtnDisabled = computed(() => {
    if (this.playQueue().length === 0) return true;
    const track = this.currentTrack();
    return track && track.hasAI;
  });

  splitBtnText = computed(() => {
    if (this.playQueue().length === 0) return 'Upload song to split';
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

  private analyser!: AnalyserNode;
  private dataArray: any;
  private bufferLength!: number;

  private pitchShiftNode: any = null;
  private animationFrameId = 0;


  constructor() {
    // Load backend URL from local storage on init if available
    if (typeof window !== 'undefined' && window.localStorage) {
      const savedUrl = localStorage.getItem('sonix_backend_url');
      if (savedUrl) {
        this.backendUrl.set(savedUrl);
      }
    }
  }

  ngAfterViewInit() {
    // Ensure media elements preserve pitch on speed change
    if (this.videoRef && this.videoRef.nativeElement) this.videoRef.nativeElement.preservesPitch = true;
    if (this.vocalsRef && this.vocalsRef.nativeElement) this.vocalsRef.nativeElement.preservesPitch = true;
    if (this.instRef && this.instRef.nativeElement) this.instRef.nativeElement.preservesPitch = true;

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

    // 2. AI Stems path
    this.aiVocalsGain = this.audioCtx.createGain();
    this.aiInstGain = this.audioCtx.createGain();

    this.aiVocalsSource.connect(this.aiVocalsGain);
    this.aiInstSource.connect(this.aiInstGain);

    // 3. Pitch Shifter
    this.pitchShiftNode = PitchShift(this.audioCtx);
    this.pitchShiftNode.transpose = 0;

    this.directGainNode.connect(this.pitchShiftNode);
    this.aiVocalsGain.connect(this.pitchShiftNode);
    this.aiInstGain.connect(this.pitchShiftNode);

    this.pitchShiftNode.connect(this.analyser);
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
    if (this.playQueue().length === 0) return;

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
    if (this.playQueue().length === 0) return;
    if (index < 0 || index >= this.playQueue().length) return;

    const wasPlaying = this.isPlaying();
    this.pauseMedia();

    this.currentTrackIndex.set(index);
    const track = this.playQueue()[index];

    // Clear previous lyrics when switching tracks
    this.lyrics.set([]);
    this.currentLyricIndex.set(-1);
    
    // Attempt to load locally cached AI lyrics if available
    this.tryLoadLocalLyrics(track);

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
    if (this.playQueue().length === 0) return;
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
  }

  pauseMedia() {
    if (this.playQueue().length === 0) return;

    this.vocalsRef.nativeElement.pause();
    this.instRef.nativeElement.pause();
    this.videoRef.nativeElement.pause();
    this.isPlaying.set(false);
  }

  togglePlay() {
    if (this.playQueue().length === 0) return;
    if (this.isPlaying()) {
      this.pauseMedia();
    } else {
      this.playMedia();
    }
  }

  @HostListener('window:keydown', ['$event'])
  handleGlobalKeydown(event: KeyboardEvent) {
    const target = event.target as HTMLElement;
    if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') return;

    if (event.code === 'Space') {
      event.preventDefault();
      this.togglePlay();
    } else if (event.key === 'v' || event.key === 'V') {
      event.preventDefault();
      this.togglePlaybackMode();
    } else if (event.shiftKey && event.key === '>') {
      event.preventDefault();
      this.skipNext();
    } else if (event.shiftKey && event.key === '<') {
      event.preventDefault();
      this.skipPrev();
    } else if (event.key === 'm' || event.key === 'M') {
      event.preventDefault();
      this.toggleMute();
    } else if (event.key === 'l' || event.key === 'L') {
      event.preventDefault();
      this.toggleLyrics();
    } else if (event.key === 'f' || event.key === 'F') {
      event.preventDefault();
      this.toggleTheaterMode();
    } else if (event.key === 'Escape') {
      if (this.isEnlarged()) {
        event.preventDefault();
        this.toggleTheaterMode();
      }
    }
  }

  @HostListener('document:click', ['$event'])
  onDocumentClick(event: MouseEvent) {
    if (this.isLibraryExpanded()) {
      const target = event.target as HTMLElement;
      if (!target.closest('.floating-library-panel') && !target.closest('.btn-floating-library')) {
        this.isLibraryExpanded.set(false);
      }
    }
  }

  skipNext(consume = true) {
    if (this.playQueue().length === 0) return;

    let queue = [...this.playQueue()];
    let nextIndex = this.currentTrackIndex() + 1;

    if (consume) {
      const currentIndex = this.currentTrackIndex();
      queue.splice(currentIndex, 1);
      this.playQueue.set(queue);

      if (queue.length === 0) {
        this.pauseMedia();
        this.currentTrackIndex.set(0);
        return;
      }

      // Because we removed the item, the next item slides into the current index
      nextIndex = currentIndex;
    }

    if (this.isShuffle()) {
      nextIndex = Math.floor(Math.random() * queue.length);
    } else if (nextIndex >= queue.length) {
      nextIndex = 0;
    }

    this.selectTrack(nextIndex);
  }

  skipPrev() {
    if (this.playQueue().length === 0) return;
    let prevIndex = this.currentTrackIndex() - 1;
    if (prevIndex < 0) {
      prevIndex = this.playQueue().length - 1;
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
    this.isMuted.update(v => !v);
    this.updateDSPGains();
  }


  updatePitch() {
    if (this.pitchOffset() > 12) this.pitchOffset.set(12);
    if (this.pitchOffset() < -12) this.pitchOffset.set(-12);
    if (this.pitchShiftNode) {
      this.pitchShiftNode.transpose = this.pitchOffset();
    }
  }

  // --- Dynamic Slider Controls ---

  onProgressChange(e: Event) {
    if (this.playQueue().length === 0) return;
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

  async handleOutputFolderSelect(event: Event) {
    event.stopPropagation();
    if (!(window as any).showDirectoryPicker) {
      this.safariOutputFolder.nativeElement.click();
      return;
    }
    try {
      const dirHandle = await (window as any).showDirectoryPicker({
        mode: 'readwrite'
      });
      this.outputDirHandle.set(dirHandle);
      if (this.sourceDirHandle()) {
        await this.scanSourceFolder();
      }
    } catch (err) {
      console.error("Output folder selection failed:", err);
    }
  }

  async handleFolderSelect(event: Event) {
    event.stopPropagation();
    if (!(window as any).showDirectoryPicker) {
      this.safariSourceFolder.nativeElement.click();
      return;
    }
    try {
      const dirHandle = await (window as any).showDirectoryPicker({
        mode: 'readwrite'
      });
      this.sourceDirHandle.set(dirHandle);
      await this.scanSourceFolder();
    } catch (err) {
      console.error("Folder selection failed:", err);
    }
  }

  onSafariSourceFolderSelected(e: Event) {
    const input = e.target as HTMLInputElement;
    if (input.files && input.files.length > 0) {
      this.safariSourceFiles.set(Array.from(input.files));
      this.scanSourceFolder();
    }
  }

  onSafariOutputFolderSelected(e: Event) {
    const input = e.target as HTMLInputElement;
    if (input.files && input.files.length > 0) {
      this.safariOutputFiles.set(Array.from(input.files));
      if (this.sourceDirHandle() || this.safariSourceFiles().length > 0) {
        this.scanSourceFolder();
      }
    }
  }

  async scanSourceFolder() {
    if (!this.sourceDirHandle() && this.safariSourceFiles().length === 0) return;
    try {
      const currentPlaylist: any[] = [];

      if (this.sourceDirHandle()) {
        for await (const entry of this.sourceDirHandle().values()) {
          if (entry.kind === 'file') {
            const name = entry.name.toLowerCase();
            if (!entry.name.startsWith('.') && (name.endsWith('.mp3') || name.endsWith('.wav') || name.endsWith('.m4a') || name.endsWith('.mp4'))) {
              const file = await entry.getFile();

              const baseName = file.name.replace(/\.[^/.]+$/, "");
              let stems: { vocals: File | null, inst: File, hasLyrics?: boolean } | null = null;
              const targetDir = this.outputDirHandle() ? this.outputDirHandle() : this.sourceDirHandle();
              try {
                const songFolder = await targetDir.getDirectoryHandle(baseName);
                const instHandle = await songFolder.getFileHandle('accompaniment.wav');
                let vocalsFile = null;
                try {
                  const vocalsHandle = await songFolder.getFileHandle('vocals.wav');
                  vocalsFile = await vocalsHandle.getFile();
                } catch (e) { }
                
                let hasLyrics = false;
                try {
                  await songFolder.getFileHandle('lyrics.lrc');
                  hasLyrics = true;
                } catch (e) {}

                stems = {
                  vocals: vocalsFile,
                  inst: await instHandle.getFile(),
                  hasLyrics: hasLyrics
                };
                console.log(`Auto-detected stems for: ${baseName}`);
              } catch (e) { }

              this.processUploadedFile(file, true, currentPlaylist, stems);
            }
          }
        }
      } else if (this.safariSourceFiles().length > 0) {
        const files = this.safariSourceFiles();
        for (const file of files) {
          const name = file.name.toLowerCase();
          if (!file.name.startsWith('.') && (name.endsWith('.mp3') || name.endsWith('.wav') || name.endsWith('.m4a') || name.endsWith('.mp4'))) {
            const baseName = file.name.replace(/\.[^/.]+$/, "");
            let stems: { vocals: File | null, inst: File, hasLyrics?: boolean } | null = null;

            const targetFiles = this.safariOutputFiles().length > 0 ? this.safariOutputFiles() : files;
            const vocalsFile = targetFiles.find(f => f.webkitRelativePath.includes(`${baseName}/vocals.wav`));
            const instFile = targetFiles.find(f => f.webkitRelativePath.includes(`${baseName}/accompaniment.wav`));

            if (instFile) {
              stems = { vocals: vocalsFile || null, inst: instFile };
              console.log(`Auto-detected Safari stems for: ${baseName}`);
            }

            this.processUploadedFile(file, true, currentPlaylist, stems);
          }
        }
      }

      // Sort the library alphabetically by name, respecting numbers (e.g., "Track 2" comes before "Track 10")
      currentPlaylist.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
      this.localLibrary.set(currentPlaylist);

      // Cross-sync stem status between play queue and local library!
      const queue = this.playQueue();
      let queueUpdated = false;
      for (const t of currentPlaylist) {
        const match = queue.find(q => q.name === t.name);
        if (match) {
          // If queue has it but library doesn't
          if (match.hasAI && !t.hasAI) t.hasAI = true;
          if (match.hasLyrics && !t.hasLyrics) t.hasLyrics = true;
          
          // If library has it but queue doesn't
          if (!match.hasAI && t.hasAI || !match.hasLyrics && t.hasLyrics) {
            match.hasAI = t.hasAI || match.hasAI;
            match.aiVocalsUrl = t.aiVocalsUrl || match.aiVocalsUrl;
            match.aiInstUrl = t.aiInstUrl || match.aiInstUrl;
            match.hasLyrics = t.hasLyrics || match.hasLyrics;
            queueUpdated = true;
            
            // Hot-load into audio engines if it's the current track
            if (this.currentTrack() === match && match.aiInstUrl) {
              this.vocalsRef.nativeElement.src = match.aiVocalsUrl;
              this.instRef.nativeElement.src = match.aiInstUrl;
              this.vocalsRef.nativeElement.load();
              this.instRef.nativeElement.load();
            }
          }
        }
      }

      // Always trigger reactivity to ensure displayArtist, track state, and buttons update instantly
      this.playQueue.set([...queue]);

      if (currentPlaylist.length === 0) {
        alert("No supported media files found in this folder.");
      }
    } catch (err) {
      console.error("Folder scan failed:", err);
    }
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

  private processUploadedFile(file: File, skipPlay: boolean = false, bulkList: any[] | null = null, existingStems: { vocals: File | null, inst: File, hasLyrics?: boolean } | null = null) {
    const isVideo = file.type.startsWith('video/') || file.name.toLowerCase().endsWith('.mp4');
    const fileURL = URL.createObjectURL(file);

    const newTrack: any = {
      id: `custom-${Date.now()}-${Math.random()}`,
      name: file.name.replace(/\.[^/.]+$/, ""),
      artist: isVideo ? 'Local Video' : 'Local Audio',
      duration: '--:--',
      url: fileURL,
      isVid: isVideo,
      isCustom: true,
      file: file,
      hasLyrics: false
    };

    if (existingStems && existingStems.inst) {
      newTrack.hasAI = true;
      newTrack.aiInstUrl = URL.createObjectURL(existingStems.inst);
      if (existingStems.vocals) {
        newTrack.aiVocalsUrl = URL.createObjectURL(existingStems.vocals);
      } else {
        newTrack.aiVocalsUrl = '';
      }
      if (existingStems.hasLyrics) {
        newTrack.hasLyrics = true;
      }
    }

    if (bulkList) {
      bulkList.push(newTrack);
    } else {
      this.localLibrary.set([...this.localLibrary(), newTrack]);
      const currentList = [...this.playQueue(), newTrack];
      this.playQueue.set(currentList);
      if (!skipPlay) {
        this.currentTrackIndex.set(currentList.length - 1);
      }
    }

    if (!bulkList && !skipPlay) {
      this.selectTrack(this.currentTrackIndex());
      // Auto process execution loops blocked here to guarantee separation remains completely manual.
    }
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
    if (this.playQueue().length === 0) return;
    const track = this.currentTrack();
    if (!track || !track.file || track.hasAI || track.isProcessing) return;
    await this.processTrackAI(track, true);
  }

  async batchSplitAll() {
    const queue = this.playQueue();
    for (let i = 0; i < queue.length; i++) {
      const track = queue[i];
      if (!track.hasAI && track.file && !track.isProcessing) {
        const isCurrent = (this.currentTrackIndex() === i);
        await this.processTrackAI(track, isCurrent);
      }
    }
  }

  private updateTrackProgress(track: any, text: string, updateGlobalUI: boolean, width?: string, color?: string) {
    track.progressText = text;
    if (updateGlobalUI) {
      if (width) this.progressFillWidth.set(width);
      if (color) this.progressColor.set(color);
      this.progressStatusText.set(text);
    }
  }

  async processTrackAI(track: any, updateGlobalUI: boolean = false) {
    const file = track.file;
    const selectedEngine = this.splitSourceRef.nativeElement.value;
    const apiToken = this.apiTokenRef.nativeElement.value.trim();

    if (selectedEngine === 'cloud_replicate' && !apiToken) {
      alert("Please enter a valid Replicate API Token (starts with r8_) to run studio-quality separation!");
      return;
    }

    track.isProcessing = true;
    if (updateGlobalUI) {
      this.showProgressBar.set(true);
    }

    this.updateTrackProgress(track, 'Starting...', updateGlobalUI, '10%', 'var(--primary)');

    if (selectedEngine === 'cloud_hf') {
      // client-side Hugging Face API call
      this.updateTrackProgress(track, 'Uploading to HF GPU Queue...', updateGlobalUI);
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

        this.updateTrackProgress(track, 'Separation split in progress on GPU...', updateGlobalUI, '45%');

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

        this.updateTrackProgress(track, 'Downloading isolated stem...', updateGlobalUI, '75%');

        const instBlob = await fetch(`${spaceUrl}/file=${instPath}`).then(r => r.blob());

        track.aiVocalsUrl = '';
        track.aiInstUrl = URL.createObjectURL(instBlob);
        track.hasAI = true;
        track.isProcessing = false;

        this.updateTrackProgress(track, 'AI Cloud Stems Loaded!', updateGlobalUI, '100%');

        if (updateGlobalUI) {
          this.selectTrack(this.currentTrackIndex());
          setTimeout(() => this.playMedia(), 150);
          setTimeout(() => {
            this.showProgressBar.set(false);
          }, 3000);
        }

      } catch (error: any) {
        console.error(error);
        track.isProcessing = false;
        this.updateTrackProgress(track, 'Cloud Queue Congested', updateGlobalUI, '100%', 'var(--accent)');

        if (updateGlobalUI) {
          setTimeout(() => {
            this.showProgressBar.set(false);
            alert("Hugging Face API failed. Please try Local AI or local DSP.");
          }, 3000);
        }
      }
    } else {
      // Server-side Local or Replicate split
      const statusText = selectedEngine === 'cloud_replicate'
        ? 'Uploading to Replicate AI Cloud...'
        : 'Uploading to Local Processor...';
      this.updateTrackProgress(track, statusText, updateGlobalUI);

      try {
        const formData = new FormData();
        formData.append('file', file);
        formData.append('engine', selectedEngine);
        formData.append('token', apiToken);

        if (selectedEngine === 'cloud_replicate') {
          this.updateTrackProgress(track, 'Separating on high-speed NVIDIA Cloud GPUs (HTDemucs)...', updateGlobalUI, '35%');
        } else {
          this.updateTrackProgress(track, 'Splitting stems locally with Neural Networks...', updateGlobalUI, '30%');
        }

        const response = await fetch(`${this.backendUrl()}/api/separate`, {
          method: 'POST',
          headers: { 'ngrok-skip-browser-warning': 'true' },
          body: formData
        });

        if (!response.ok) throw new Error("Server communication failed.");

        const result = await response.json();

        if (result.status === 'success') {
          this.updateTrackProgress(track, 'Loading custom WAV stem...', updateGlobalUI, '85%');

          const encodedInstUrl = `${this.backendUrl()}${encodeURI(result.instrumental)}`;
          const instBlob = await fetch(encodedInstUrl, {
            headers: { 'ngrok-skip-browser-warning': 'true' }
          }).then(r => r.blob());

          const encodedVocalsUrl = `${this.backendUrl()}${encodeURI(result.vocals)}`;
          const vocalsBlob = await fetch(encodedVocalsUrl, {
            headers: { 'ngrok-skip-browser-warning': 'true' }
          }).then(r => r.blob());

          // SAVE TO LOCAL DIRECTORY IF AVAILABLE
          const saveTarget = this.outputDirHandle() || this.sourceDirHandle();
          if (saveTarget) {
            try {
              this.updateTrackProgress(track, 'Saving stems to local folder...', updateGlobalUI);
              const songFolder = await saveTarget.getDirectoryHandle(track.name, { create: true });

              const instHandle = await songFolder.getFileHandle('accompaniment.wav', { create: true });
              const instWritable = await instHandle.createWritable();
              await instWritable.write(instBlob);
              await instWritable.close();

              const vocalsHandle = await songFolder.getFileHandle('vocals.wav', { create: true });
              const vocalsWritable = await vocalsHandle.createWritable();
              await vocalsWritable.write(vocalsBlob);
              await vocalsWritable.close();

              console.log("Stems saved successfully to local directory!");
            } catch (e) {
              console.error("Failed to save to local directory:", e);
            }
          } else if (!(window as any).showDirectoryPicker) {
            // Safari Fallback: Trigger browser downloads
            this.updateTrackProgress(track, 'Downloading stems to browser...', updateGlobalUI);
            try {
              const iLink = document.createElement('a');
              iLink.href = URL.createObjectURL(instBlob);
              iLink.download = `${track.name}_accompaniment.wav`;
              iLink.click();

              const vLink = document.createElement('a');
              vLink.href = URL.createObjectURL(vocalsBlob);
              vLink.download = `${track.name}_vocals.wav`;
              vLink.click();
              console.log("Stems downloaded via browser fallback.");
            } catch (e) {
              console.error("Failed to trigger browser download fallback:", e);
            }
          }

          // Clean up temp files on server now that blobs are in browser memory
          try {
            await fetch(`${this.backendUrl()}/api/cleanup`, {
              method: 'POST',
              headers: { 
                'Content-Type': 'application/json',
                'ngrok-skip-browser-warning': 'true'
              },
              body: JSON.stringify({ songName: track.name })
            });
            console.log("Cleaned up temporary stems on server.");
          } catch (e) {
            console.error("Failed to clean up temp stems:", e);
          }

          track.aiVocalsUrl = URL.createObjectURL(vocalsBlob);
          track.aiInstUrl = URL.createObjectURL(instBlob);
          track.hasAI = true;
          track.isProcessing = false;
          this.syncTrackToLibrary(track);

          const loadedText = selectedEngine === 'cloud_replicate'
            ? 'HTDemucs Studio Stems Loaded!'
            : 'Local Demucs AI Stems Loaded!';
          this.updateTrackProgress(track, loadedText, updateGlobalUI, '100%');

          if (updateGlobalUI) {
            this.selectTrack(this.currentTrackIndex());
            setTimeout(() => this.playMedia(), 150);

            setTimeout(() => {
              this.showProgressBar.set(false);
            }, 3000);
          }

        } else {
          throw new Error(result.message || "Separation process failed.");
        }

      } catch (error: any) {
        console.error(error);
        track.isProcessing = false;
        this.updateTrackProgress(track, 'Separation Process Failed', updateGlobalUI, '100%', 'var(--accent)');

        if (updateGlobalUI) {
          setTimeout(() => {
            this.showProgressBar.set(false);
            alert("Backend processing failed. Is the Python server running?");
          }, 3000);
        }
      }
    }
  }

  // --- Lyrics Integration ---

  toggleLyrics() {
    this.showLyrics.update(v => !v);
    if (!this.showLyrics()) {
      this.isEditingLyrics.set(false);
    }
  }

  toggleEditLyrics() {
    if (this.isEditingLyrics()) {
      this.isEditingLyrics.set(false);
    } else {
      // Convert current lyrics to LRC format text
      const lrc = this.lyrics().map(l => {
        const m = Math.floor(l.time / 60).toString().padStart(2, '0');
        const s = (l.time % 60).toFixed(2).padStart(5, '0');
        return `[${m}:${s}] ${l.text}`;
      }).join('\n');
      this.rawLrcText.set(lrc);
      this.isEditingLyrics.set(true);
    }
  }

  async saveEditedLyrics(newText: string) {
    const track = this.currentTrack();
    if (!track) return;
    
    // Parse instantly for UI
    this.parseLRC(newText);
    this.isEditingLyrics.set(false);
    
    // Attempt to save to local hard drive via File System API
    const saveTarget = this.outputDirHandle() || this.sourceDirHandle();
    if (saveTarget) {
      try {
        const songFolder = await saveTarget.getDirectoryHandle(track.name, { create: true });
        const lrcHandle = await songFolder.getFileHandle('lyrics.lrc', { create: true });
        const lrcWritable = await lrcHandle.createWritable();
        await lrcWritable.write(newText);
        await lrcWritable.close();
      } catch (e) {
        console.error("Failed to save edited lyrics locally:", e);
      }
    }
    
    // Sync to backend temporary storage so it persists on reload
    try {
      await fetch(`${this.backendUrl()}/api/save-lyrics`, {
        method: 'POST',
        headers: { 
          'Content-Type': 'application/json',
          'ngrok-skip-browser-warning': 'true'
        },
        body: JSON.stringify({ songName: track.name, lrcText: newText })
      });
    } catch (e) {
      console.error("Failed to sync edited lyrics to server:", e);
    }
  }

  pokeLyricsProcessor() {
    if (this.isTranscribing()) return; // Already busy

    const queue = this.playQueue();
    if (queue.length === 0) return;

    // Prioritize current track, then next tracks in order
    const currentIndex = this.currentTrackIndex();
    let trackToProcess = null;

    // 1. Check current track
    if (currentIndex >= 0 && currentIndex < queue.length) {
      if (!queue[currentIndex].hasLyrics && !queue[currentIndex].isGeneratingLyrics && queue[currentIndex].file) {
        trackToProcess = queue[currentIndex];
      }
    }

    // 2. If current track is fine, check upcoming tracks
    if (!trackToProcess) {
      for (let i = currentIndex + 1; i < queue.length; i++) {
        if (!queue[i].hasLyrics && !queue[i].isGeneratingLyrics && queue[i].file) {
          trackToProcess = queue[i];
          break;
        }
      }
    }

    if (trackToProcess) {
      if (!trackToProcess.lyricsChecked) {
        // We haven't verified if the server has the lyrics cached yet. Check first!
        this.tryLoadLocalLyrics(trackToProcess);
      } else {
        // We've already verified the server doesn't have it, safe to generate!
        this.generateAILyrics(trackToProcess);
      }
    }
  }

  async generateAILyrics(targetTrack?: any) {
    const track = targetTrack || this.currentTrack();
    if (!track || !track.file) {
      alert("No local file available to transcribe. Only local files can be transcribed.");
      return;
    }

    track.isGeneratingLyrics = true;
    this.isTranscribing.set(true);
    const formData = new FormData();
    formData.append("file", track.file);

    try {
      const response = await fetch(`${this.backendUrl()}/api/transcribe`, {
        method: 'POST',
        headers: { 'ngrok-skip-browser-warning': 'true' },
        body: formData
      });
      
      if (!response.ok) {
        throw new Error("Server returned " + response.status);
      }
      
      const result = await response.json();
      if (result.status === 'success' && result.syncedLyrics) {
        if (track === this.currentTrack()) {
          this.parseLRC(result.syncedLyrics);
        }
        track.hasLyrics = true;
        this.syncTrackToLibrary(track);
        
        // Save to local FileSystem API folder so the user has the LRC file permanently
        const saveTarget = this.outputDirHandle() || this.sourceDirHandle();
        if (saveTarget) {
          try {
            // Save inside the same subfolder where accompaniment.wav goes
            const songFolder = await saveTarget.getDirectoryHandle(track.name, { create: true });
            const lrcHandle = await songFolder.getFileHandle('lyrics.lrc', { create: true });
            const lrcWritable = await lrcHandle.createWritable();
            await lrcWritable.write(result.syncedLyrics);
            await lrcWritable.close();
            console.log("Lyrics saved successfully to local stems directory!");
          } catch (e) {
            console.error("Failed to save lyrics to local directory:", e);
          }
        }
      } else {
        alert("AI Transcription failed or returned empty lyrics.");
      }
    } catch (e) {
      console.error("Transcription error:", e);
      alert("Failed to transcribe. Is the Python server running with faster-whisper installed?");
    } finally {
      track.isGeneratingLyrics = false;
      this.isTranscribing.set(false);
      // Once done, check if there's another track in the queue waiting for lyrics!
      setTimeout(() => this.pokeLyricsProcessor(), 1000);
    }
  }

  async tryLoadLocalLyrics(track: any) {
    if (!track.isCustom || !track.file) return;
    
    // Mark as checked so the background processor knows we've already asked the server
    track.lyricsChecked = true;

    // the song name used for stems folder is the file name without extension
    const nameWithoutExt = track.file.name.substring(0, track.file.name.lastIndexOf('.'));
    const lrcUrl = `${this.backendUrl()}/stems/${encodeURIComponent(nameWithoutExt)}/lyrics.lrc`;
    
    try {
      const response = await fetch(lrcUrl, {
        headers: { 'ngrok-skip-browser-warning': 'true' }
      });
      if (response.ok) {
        const lrcText = await response.text();
        if (this.currentTrack() === track) {
          this.parseLRC(lrcText);
        }
        track.hasLyrics = true;
        this.syncTrackToLibrary(track);

        // Save to local FileSystem API folder so the user has the LRC file permanently, if we have access
        const saveTarget = this.outputDirHandle() || this.sourceDirHandle();
        if (saveTarget) {
          try {
            const songFolder = await saveTarget.getDirectoryHandle(track.name, { create: true });
            const lrcHandle = await songFolder.getFileHandle('lyrics.lrc', { create: true });
            const lrcWritable = await lrcHandle.createWritable();
            await lrcWritable.write(lrcText);
            await lrcWritable.close();
          } catch (e) {
            // Already exists or permission denied, ignore silently
          }
        }
      }
    } catch (e) { }
    
    // After checking local cache, poke the background processor to auto-generate if needed
    this.pokeLyricsProcessor();
  }

  parseLRC(lrcText: string) {
    const lines = lrcText.split('\n');
    const parsedLyrics: {time: number, text: string}[] = [];
    const timeRegex = /\[(\d{2}):(\d{2}(?:\.\d{2,3})?)\](.*)/;

    for (const line of lines) {
      const match = timeRegex.exec(line);
      if (match) {
        const minutes = parseInt(match[1], 10);
        const seconds = parseFloat(match[2]);
        const text = match[3].trim();
        const totalSeconds = (minutes * 60) + seconds;
        parsedLyrics.push({ time: totalSeconds, text });
      }
    }

    this.lyrics.set(parsedLyrics);
  }

  // --- HTML5 Audio View Events ---

  private onTimeUpdate() {
    const video = this.videoRef.nativeElement;
    if (this.playQueue().length === 0 || isNaN(video.duration)) return;

    const current = video.currentTime;
    const duration = video.duration;

    this.progress.set((current / duration) * 100);
    const currentStr = this.formatTime(current);
    const durationStr = this.formatTime(duration);
    
    this.currentTimeLabel.set(currentStr);
    this.durationTimeLabel.set(durationStr);

    // Sync Lyrics
    const lyricsList = this.lyrics();
    if (lyricsList.length > 0 && this.showLyrics()) {
      let activeIndex = -1;
      for (let i = 0; i < lyricsList.length; i++) {
        if (current >= lyricsList[i].time) {
          activeIndex = i;
        } else {
          break;
        }
      }
      if (this.currentLyricIndex() !== activeIndex) {
        this.currentLyricIndex.set(activeIndex);
        // Auto-scroll to the active lyric
        setTimeout(() => {
          const activeEl = document.querySelector('.lyric-line.active');
          if (activeEl) {
            activeEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }
        }, 50);
      }
    }

    // Stems drift-guard synchronization check
    const track = this.currentTrack();
    if (track) {
      if (track.duration === '--:--') {
        track.duration = durationStr;
      }
      
      if (track.hasAI && this.isPlaying()) {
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
  }

  private onEnded() {
    if (this.playQueue().length === 0) return;
    if (this.repeatMode() === 'one') {
      const video = this.videoRef.nativeElement;
      video.currentTime = 0;
      video.play().catch(e => { });
    } else {
      this.skipNext();
      setTimeout(() => this.playMedia(), 150);
    }
  }

  private onPlay() {
    if (this.playQueue().length === 0) return;
    const track = this.currentTrack();
    if (track && track.hasAI && this.playbackMode() !== 'original') {
      this.vocalsRef.nativeElement.play().catch(e => { });
      this.instRef.nativeElement.play().catch(e => { });
    }
    this.isPlaying.set(true);
    this.updateDSPGains();
  }

  private onPause() {
    if (this.playQueue().length === 0) return;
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

    if (!this.audioContextInitialized() || !this.isPlaying() || this.playQueue().length === 0) {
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
    if (!ctx) return;
    ctx.beginPath();
    ctx.moveTo(0, height / 2);
    ctx.lineTo(width, height / 2);
    ctx.strokeStyle = 'rgba(0, 240, 255, 0.15)';
    ctx.lineWidth = 2;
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



  private get canvasCtx(): CanvasRenderingContext2D {
    return this.canvasRef.nativeElement.getContext('2d')!;
  }

  // --- Queue Management ---

  addToQueue(track: any) {
    if (this.isInQueue(track)) return; // Prevent duplicates
    this.playQueue.set([...this.playQueue(), track]);
    this.pokeLyricsProcessor();
  }

  isInQueue(track: any): boolean {
    return this.playQueue().some(q => q.name === track.name);
  }

  syncTrackToLibrary(track: any) {
    const lib = this.localLibrary();
    const match = lib.find(t => t.name === track.name);
    if (match) {
      match.hasAI = track.hasAI;
      match.aiVocalsUrl = track.aiVocalsUrl;
      match.aiInstUrl = track.aiInstUrl;
      match.hasLyrics = track.hasLyrics;
      this.localLibrary.set([...lib]);
    }
  }

  removeFromQueue(index: number) {
    const newQueue = [...this.playQueue()];
    newQueue.splice(index, 1);
    this.playQueue.set(newQueue);

    if (this.currentTrackIndex() === index) {
      this.pauseMedia();
      if (newQueue.length > 0) {
        this.selectTrack(Math.min(index, newQueue.length - 1));
      } else {
        this.currentTrackIndex.set(0);
      }
    } else if (this.currentTrackIndex() > index) {
      this.currentTrackIndex.set(this.currentTrackIndex() - 1);
    }
  }

  shuffleQueue() {
    const queue = [...this.playQueue()];
    for (let i = queue.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [queue[i], queue[j]] = [queue[j], queue[i]];
    }
    this.playQueue.set(queue);
    this.currentTrackIndex.set(0);
    this.selectTrack(0);
  }

  drop(event: CdkDragDrop<any[]>) {
    const currentQueue = [...this.playQueue()];
    const oldIndex = event.previousIndex;
    const newIndex = event.currentIndex;

    moveItemInArray(currentQueue, oldIndex, newIndex);
    this.playQueue.set(currentQueue);

    // Adjust currentTrackIndex if necessary
    const currPlaying = this.currentTrackIndex();
    if (currPlaying === oldIndex) {
      this.currentTrackIndex.set(newIndex);
    } else if (currPlaying > oldIndex && currPlaying <= newIndex) {
      this.currentTrackIndex.set(currPlaying - 1);
    } else if (currPlaying < oldIndex && currPlaying >= newIndex) {
      this.currentTrackIndex.set(currPlaying + 1);
    }
  }

  onSearchChange(e: Event) {
    const input = e.target as HTMLInputElement;
    this.searchQuery.set(input.value);
    this.libraryDisplayLimit.set(this.displayLimit); // Reset limit on new search
  }

  loadMoreLibrary() {
    this.libraryDisplayLimit.update(val => val + this.displayLimit);
  }

  toggleLibrary() {
    this.isLibraryExpanded.update(v => !v);
  }

  openSettings() {
    this.showSettings.set(true);
  }

  closeSettings() {
    this.showSettings.set(false);
  }

  saveSettings(urlInput: string) {
    let finalUrl = urlInput.trim();
    // remove trailing slash if exists
    if (finalUrl.endsWith('/')) {
      finalUrl = finalUrl.slice(0, -1);
    }
    this.backendUrl.set(finalUrl);
    
    if (typeof window !== 'undefined' && window.localStorage) {
      localStorage.setItem('sonix_backend_url', finalUrl);
    }
    
    this.closeSettings();
  }


}