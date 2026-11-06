const DEBUG = true;
function log(...args) {
    if (DEBUG) console.log("[Reels Controller]", ...args);
}

class ReelsController {
    constructor() {
        this.activeVideo = null;
        this.initializedVideos = new WeakSet();
        this.playbackSpeed = 1;
        this.ui = null;
        this.isDragging = false;
        
        // Navigation Blocker State
        this.blockNav = true;
        this.navHideCompletely = false;
        this.blockedNavItems = {
            home: true,
            reels: true,
            search: true,
            explore: true,
            notifications: true,
            profile: true,
            messages: true,
            create: true,
            more: true
        };
        this.toastElement = null;
        this.toastTimeout = null;

        this.init();
    }
    
    async init() {
        log("Initializing...");
        const data = await chrome.storage.local.get([
            "instagramReelsPlaybackSpeed",
            "instagramBlockNavigation",
            "instagramNavHideCompletely",
            "instagramBlockedNavItems"
        ]);

        this.playbackSpeed = data.instagramReelsPlaybackSpeed || 1;
        this.blockNav = data.instagramBlockNavigation !== undefined ? data.instagramBlockNavigation : true;
        this.navHideCompletely = data.instagramNavHideCompletely || false;
        if (data.instagramBlockedNavItems) {
            this.blockedNavItems = Object.assign({}, this.blockedNavItems, data.instagramBlockedNavItems);
        }

        // Apply visual classes for nav blocker
        this.updateNavBlockerClasses();
        this.tagNavItems();

        // Staggered checks on startup to catch async React hydration
        [100, 300, 700, 1500, 2500, 4000].forEach(delay => {
            setTimeout(() => {
                if (this.blockNav) this.tagNavItems();
            }, delay);
        });

        // Listen for settings changes across extension popups and tabs
        chrome.storage.onChanged.addListener((changes, namespace) => {
            if (namespace !== 'local') return;

            if (changes.instagramReelsPlaybackSpeed) {
                this.playbackSpeed = changes.instagramReelsPlaybackSpeed.newValue;
                if (this.activeVideo) {
                    this.activeVideo.playbackRate = this.playbackSpeed;
                    this.updateSpeedUI();
                }
            }

            if (changes.instagramBlockNavigation !== undefined) {
                this.blockNav = changes.instagramBlockNavigation.newValue;
                this.updateNavBlockerClasses();
                this.tagNavItems();
            }

            if (changes.instagramNavHideCompletely !== undefined) {
                this.navHideCompletely = changes.instagramNavHideCompletely.newValue;
                this.updateNavBlockerClasses();
                this.tagNavItems();
            }

            if (changes.instagramBlockedNavItems !== undefined) {
                this.blockedNavItems = Object.assign({}, this.blockedNavItems, changes.instagramBlockedNavItems.newValue);
                this.tagNavItems();
            }
        });

        this.createUI();
        this.setupNavBlockerListeners();
        this.startObserver();
        this.startPeriodicCheck();
        this.setupKeyboardShortcuts();
    }

    // =========================================================================
    // Navigation Blocker
    // =========================================================================

    updateNavBlockerClasses() {
        const isBlocked = !!this.blockNav;
        const isHide = !!this.navHideCompletely;

        if (document.documentElement) {
            document.documentElement.classList.toggle('ig-nav-blocked', isBlocked);
            document.documentElement.classList.toggle('ig-nav-hide-completely', isHide);
        }
        if (document.body) {
            document.body.classList.toggle('ig-nav-blocked', isBlocked);
            document.body.classList.toggle('ig-nav-hide-completely', isHide);
        }
    }

    getNavItemType(el) {
        if (!el || !(el instanceof Element)) return null;

        const href = (el.getAttribute('href') || el.closest('a')?.getAttribute('href') || '').toLowerCase();
        
        // Check href first for unambiguous navigation links
        if (href === '/' || href.endsWith('instagram.com/')) return 'home';
        if (href.startsWith('/reels') || href.includes('/reel/')) return 'reels';
        if (href.startsWith('/explore')) return 'explore';
        if (href.startsWith('/direct')) return 'messages';
        if (href.includes('threads.net')) return 'more';

        // Extract labels from aria-label, svg title, alt, and inner text
        const labels = [];
        if (el.getAttribute('aria-label')) labels.push(el.getAttribute('aria-label').toLowerCase());
        el.querySelectorAll('[aria-label]').forEach(child => {
            labels.push(child.getAttribute('aria-label').toLowerCase());
        });
        el.querySelectorAll('title').forEach(t => {
            labels.push((t.textContent || '').toLowerCase());
        });
        el.querySelectorAll('img[alt]').forEach(img => {
            labels.push(img.getAttribute('alt').toLowerCase());
        });

        const text = (el.innerText || el.textContent || '').trim().toLowerCase();
        const combined = [...labels, text].join(' ');

        if (combined.includes('home') || combined.includes('instagram')) return 'home';
        if (combined.includes('reels') || combined.includes('reel')) return 'reels';
        if (combined.includes('explore')) return 'explore';
        if (combined.includes('search')) return 'search';
        if (combined.includes('notification') || combined.includes('activity')) return 'notifications';
        if (combined.includes('message') || combined.includes('direct') || combined.includes('messenger')) return 'messages';
        if (combined.includes('new post') || combined.includes('create')) return 'create';
        if (combined.includes('profile') || el.querySelector('img[data-testid="user-avatar"]') || el.querySelector('img[alt*="profile"]')) return 'profile';
        if (combined.includes('more') || combined.includes('setting') || combined.includes('option') || combined.includes('threads')) return 'more';

        // Handle profile URL pattern (e.g. /username/)
        if (href.startsWith('/') && !href.startsWith('/p/') && !href.startsWith('/stories/') && !href.startsWith('/tv/')) {
            const parts = href.split('/').filter(Boolean);
            if (parts.length === 1) return 'profile';
        }

        return 'more';
    }

    findNavElements() {
        const candidates = new Set();

        // 1. Direct sidebar navigation links
        const linkSelectors = [
            'a[href="/"]',
            'a[href^="/reels"]',
            'a[href^="/explore"]',
            'a[href^="/direct"]',
            'a[href*="threads.net"]'
        ];
        document.querySelectorAll(linkSelectors.join(',')).forEach(el => {
            const rect = el.getBoundingClientRect();
            if (rect.left < 280 || rect.top > (window.innerHeight - 80)) {
                candidates.add(el);
            }
        });

        // 2. Query SVG elements by aria-label
        const navLabels = [
            'Home', 'Search', 'Explore', 'Reels', 'Messages', 'Direct', 'Messenger',
            'Notifications', 'Activity', 'Activity Feed', 'New post', 'Create',
            'Settings', 'More options', 'More', 'Threads', 'Your profile', 'Profile'
        ];
        navLabels.forEach(label => {
            document.querySelectorAll(`svg[aria-label="${label}" i]`).forEach(svg => {
                const interactive = svg.closest('a, button, [role="button"], [role="link"]') || svg.parentElement;
                if (interactive) candidates.add(interactive);
            });
        });

        // 3. SVG with <title> matching navigation labels
        document.querySelectorAll('svg title').forEach(titleEl => {
            const text = (titleEl.textContent || '').trim().toLowerCase();
            if (navLabels.some(l => l.toLowerCase() === text)) {
                const svg = titleEl.closest('svg');
                if (svg) {
                    const interactive = svg.closest('a, button, [role="button"], [role="link"]') || svg.parentElement;
                    if (interactive) candidates.add(interactive);
                }
            }
        });

        // 4. Any elements with aria-label matching nav items
        navLabels.forEach(label => {
            document.querySelectorAll(`[aria-label="${label}" i]`).forEach(el => {
                const interactive = el.closest('a, button, [role="button"], [role="link"]') || el;
                candidates.add(interactive);
            });
        });

        // 5. Profile icon in sidebar
        document.querySelectorAll('img[alt*="profile picture" i], img[data-testid="user-avatar"]').forEach(img => {
            const rect = img.getBoundingClientRect();
            if (rect.left < 280 || rect.top > (window.innerHeight - 80)) {
                const interactive = img.closest('a, button, [role="button"]') || img;
                candidates.add(interactive);
            }
        });

        // 6. Any single-segment username link in the left rail (e.g. /username/)
        document.querySelectorAll('a[href^="/"]').forEach(a => {
            const href = a.getAttribute('href') || '';
            if (href.startsWith('/') && !href.startsWith('/p/') && !href.startsWith('/stories/') && !href.startsWith('/explore') && !href.startsWith('/reels') && !href.startsWith('/direct')) {
                const parts = href.split('/').filter(Boolean);
                if (parts.length === 1) {
                    const rect = a.getBoundingClientRect();
                    if (rect.left < 280 && rect.width < 120 && rect.height > 0) {
                        candidates.add(a);
                    }
                }
            }
        });

        return Array.from(candidates).filter(el => !el.closest('.ig-reels-controller'));
    }

    findItemSlot(interactiveEl) {
        if (!interactiveEl || !(interactiveEl instanceof Element)) return interactiveEl;
        let current = interactiveEl;

        for (let i = 0; i < 4; i++) {
            const parent = current.parentElement;
            if (!parent || parent === document.body || parent === document.documentElement) break;

            // Check if parent contains siblings that are also distinct navigation items
            const navElements = parent.querySelectorAll(
                'a[href="/"], a[href^="/reels"], a[href^="/explore"], a[href^="/direct"], a[href*="threads.net"], svg[aria-label]'
            );
            
            let count = 0;
            for (const item of navElements) {
                if (item.matches('a[href="/"], a[href^="/reels"], a[href^="/explore"], a[href^="/direct"], a[href*="threads.net"]')) {
                    count++;
                } else if (item.matches('svg[aria-label]')) {
                    const label = item.getAttribute('aria-label') || '';
                    if (/^(Home|Search|Explore|Reels|Messages|Direct|Notifications|Activity|New post|Create|Settings|More|Threads)$/i.test(label)) {
                        count++;
                    }
                }
            }

            if (count > 1) {
                // Parent holds multiple navigation items, so current is this item's specific slot
                break;
            }
            current = parent;
        }

        return current;
    }

    tagNavItems() {
        if (!this.blockNav) {
            document.querySelectorAll('[data-ig-nav-blocked], [data-ig-nav-slot]').forEach(el => {
                el.removeAttribute('data-ig-nav-blocked');
                el.removeAttribute('data-ig-nav-slot');
                el.style.removeProperty('display');
                el.style.removeProperty('opacity');
                el.style.removeProperty('filter');
                el.style.removeProperty('pointer-events');
                el.style.removeProperty('cursor');
            });
            return;
        }

        const navElements = this.findNavElements();

        navElements.forEach(item => {
            const type = this.getNavItemType(item);
            if (!type) return;

            const isBlocked = this.blockedNavItems[type] !== false;
            const slot = this.findItemSlot(item);

            if (isBlocked) {
                item.setAttribute('data-ig-nav-type', type);
                item.setAttribute('data-ig-nav-blocked', 'true');

                if (slot && slot !== item) {
                    slot.setAttribute('data-ig-nav-type', type);
                    slot.setAttribute('data-ig-nav-slot', 'true');
                    slot.setAttribute('data-ig-nav-blocked', 'true');
                }

                if (this.navHideCompletely) {
                    // Complete hiding mode
                    if (slot) {
                        slot.style.setProperty('display', 'none', 'important');
                    }
                    item.style.setProperty('display', 'none', 'important');
                } else {
                    // Dimmed / Disabled mode
                    const targetToStyle = (slot && slot !== item) ? slot : item;
                    targetToStyle.style.removeProperty('display');
                    targetToStyle.style.setProperty('opacity', '0.15', 'important');
                    targetToStyle.style.setProperty('filter', 'grayscale(100%)', 'important');
                    targetToStyle.style.setProperty('cursor', 'not-allowed', 'important');

                    item.style.removeProperty('display');
                    item.style.setProperty('opacity', '0.15', 'important');
                    item.style.setProperty('filter', 'grayscale(100%)', 'important');
                    item.style.setProperty('cursor', 'not-allowed', 'important');
                }
            } else {
                item.removeAttribute('data-ig-nav-blocked');
                item.style.removeProperty('display');
                item.style.removeProperty('opacity');
                item.style.removeProperty('filter');
                item.style.removeProperty('pointer-events');
                item.style.removeProperty('cursor');

                if (slot) {
                    slot.removeAttribute('data-ig-nav-blocked');
                    slot.removeAttribute('data-ig-nav-slot');
                    slot.style.removeProperty('display');
                    slot.style.removeProperty('opacity');
                    slot.style.removeProperty('filter');
                    slot.style.removeProperty('pointer-events');
                    slot.style.removeProperty('cursor');
                }
            }
        });
    }

    checkIfNavTarget(target) {
        if (!target || !(target instanceof Element)) return { isNav: false, blocked: false, type: null };

        // Never block our own controller elements
        if (target.closest('.ig-reels-controller')) {
            return { isNav: false, blocked: false, type: null };
        }

        // 1. Direct tagged element or descendant of tagged element
        const tagged = target.closest('[data-ig-nav-blocked="true"]');
        if (tagged) {
            const type = tagged.getAttribute('data-ig-nav-type') || 'navigation';
            const isBlocked = this.blockedNavItems[type] !== false;
            return { isNav: true, blocked: isBlocked, type };
        }

        // 2. Fallback: Catch clicks on navigation elements even before tagging cycle
        const navSelectors = [
            'a[href="/"]',
            'a[href^="/reels"]',
            'a[href^="/explore"]',
            'a[href^="/direct"]',
            'a[href*="threads.net"]',
            'svg[aria-label="Home" i]',
            'svg[aria-label="Search" i]',
            'svg[aria-label="Explore" i]',
            'svg[aria-label="Reels" i]',
            'svg[aria-label="Messages" i]',
            'svg[aria-label="Direct" i]',
            'svg[aria-label="Messenger" i]',
            'svg[aria-label="Notifications" i]',
            'svg[aria-label="Activity" i]',
            'svg[aria-label="New post" i]',
            'svg[aria-label="Create" i]',
            'svg[aria-label="Settings" i]',
            'svg[aria-label="More options" i]',
            'svg[aria-label="More" i]',
            'svg[aria-label="Threads" i]',
            'img[alt*="profile picture" i]',
            'img[data-testid="user-avatar"]'
        ];

        const match = target.closest(navSelectors.join(','));
        if (match) {
            const rect = match.getBoundingClientRect();
            // Verify item is located in navigation sidebar rail or mobile bottom bar
            if (rect.left < 280 || rect.top > (window.innerHeight - 80)) {
                const type = this.getNavItemType(match);
                const isBlocked = type ? (this.blockedNavItems[type] !== false) : true;
                return { isNav: true, blocked: isBlocked, type: type || 'navigation' };
            }
        }

        return { isNav: false, blocked: false, type: null };
    }

    showBlockedToast(type) {
        if (!this.toastElement) {
            this.toastElement = document.createElement('div');
            this.toastElement.className = 'ig-nav-blocked-toast';
            document.body.appendChild(this.toastElement);
        }

        const typeNames = {
            home: 'Home',
            reels: 'Reels',
            search: 'Search',
            explore: 'Explore',
            notifications: 'Notifications',
            profile: 'Profile',
            messages: 'Direct Messages',
            create: 'Create Post',
            more: 'Navigation'
        };
        const friendlyName = typeNames[type] || 'Navigation';

        this.toastElement.textContent = `🚫 ${friendlyName} is blocked (Focus Mode)`;
        this.toastElement.classList.add('visible');

        clearTimeout(this.toastTimeout);
        this.toastTimeout = setTimeout(() => {
            if (this.toastElement) {
                this.toastElement.classList.remove('visible');
            }
        }, 1800);
    }

    setupNavBlockerListeners() {
        const handleNavEvent = (e) => {
            if (!this.blockNav) return;

            const navCheck = this.checkIfNavTarget(e.target);
            if (navCheck.blocked) {
                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation();

                if (e.type === 'click' || (e.type === 'keydown' && (e.key === 'Enter' || e.key === ' '))) {
                    this.showBlockedToast(navCheck.type);
                }
                return false;
            }
        };

        // Capture phase listeners to intercept clicks and interactions before React/DOM handlers
        window.addEventListener('click', handleNavEvent, true);
        window.addEventListener('auxclick', handleNavEvent, true); // Middle click
        window.addEventListener('mousedown', handleNavEvent, true);
        window.addEventListener('pointerdown', handleNavEvent, true);
        window.addEventListener('keydown', handleNavEvent, true);
    }

    // =========================================================================
    // Reels Controller
    // =========================================================================

    startObserver() {
        let navTagDebounce = null;
        const observer = new MutationObserver(() => {
            this.checkForActiveVideo();

            if (this.blockNav && !navTagDebounce) {
                navTagDebounce = setTimeout(() => {
                    this.tagNavItems();
                    navTagDebounce = null;
                }, 200);
            }
        });
        if (document.body) {
            observer.observe(document.body, { childList: true, subtree: true });
        }
    }
    
    startPeriodicCheck() {
        // Run frequently to ensure position stays updated during scrolling
        setInterval(() => this.checkForActiveVideo(), 200);

        // Periodically verify navigation blocker tagging for dynamically re-rendered elements
        let checkCounter = 0;
        setInterval(() => {
            checkCounter++;
            if (this.blockNav && checkCounter % 4 === 0) { // Every 800ms
                this.tagNavItems();
            }
        }, 200);
    }
    
    checkForActiveVideo() {
        const videos = Array.from(document.querySelectorAll('video'));
        let bestVideo = null;
        let maxScore = 0;
        
        for (const video of videos) {
            const rect = video.getBoundingClientRect();
            
            const visibleWidth = Math.max(0, Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0));
            const visibleHeight = Math.max(0, Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0));
            const visibleArea = visibleWidth * visibleHeight;
            
            if (visibleArea > 0) {
                const isPlaying = !video.paused && !video.ended && video.readyState > 2;
                const score = visibleArea * (isPlaying ? 100 : 1);
                
                if (score > maxScore) {
                    maxScore = score;
                    bestVideo = video;
                }
            }
        }
        
        if (bestVideo && bestVideo !== this.activeVideo) {
            this.attachToVideo(bestVideo);
        } else if (this.activeVideo) {
            const rect = this.activeVideo.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0 || !document.body.contains(this.activeVideo)) {
                this.activeVideo = null;
                this.ui.style.display = 'none';
            } else {
                this.updateUIPosition();
            }
        } else {
            this.ui.style.display = 'none';
        }
    }
    
    attachToVideo(video) {
        log("Attaching to new active video");
        this.activeVideo = video;
        
        video.playbackRate = this.playbackSpeed;
        
        if (!this.initializedVideos.has(video)) {
            this.initializedVideos.add(video);
            
            video.addEventListener('loadedmetadata', () => this.updateTimeUI());
            video.addEventListener('durationchange', () => this.updateTimeUI());
            video.addEventListener('timeupdate', () => this.updateTimeUI());
            video.addEventListener('ratechange', () => {
                if (video.playbackRate !== this.playbackSpeed && !this.isDragging) {
                     video.playbackRate = this.playbackSpeed;
                }
            });
            video.addEventListener('play', () => {
                video.playbackRate = this.playbackSpeed;
                this.updateTimeUI();
            });
            video.addEventListener('pause', () => this.updateTimeUI());
            video.addEventListener('volumechange', () => this.updateMuteUI());
        }
        
        this.ui.style.display = 'flex';
        this.updateUIPosition();
        this.updateSpeedUI();
        this.updateTimeUI();
        this.updateMuteUI();
        this.resetFadeTimeout();
    }
    
    updateUIPosition() {
        if (!this.ui || !this.activeVideo) return;
        const rect = this.activeVideo.getBoundingClientRect();
        
        this.ui.style.position = 'fixed';
        this.ui.style.left = `${rect.left + (rect.width / 2)}px`;
        this.ui.style.top = `${rect.bottom - 75}px`;
        this.ui.style.transform = 'translateX(-50%)';
        this.ui.style.width = `${Math.min(rect.width * 0.9, 400)}px`;
    }
    
    createUI() {
        this.ui = document.createElement('div');
        this.ui.className = 'ig-reels-controller';
        this.ui.innerHTML = `
            <div class="ig-reels-controls-row">
                <div class="ig-reels-speed-controls">
                    <button class="ig-reels-speed-btn" data-speed="1">1×</button>
                    <button class="ig-reels-speed-btn" data-speed="1.5">1.5×</button>
                    <button class="ig-reels-speed-btn" data-speed="2">2×</button>
                </div>
                <div style="display:flex; gap:10px; align-items:center;">
                    <button class="ig-reels-speed-btn ig-reels-mute-btn" style="padding: 4px 6px;">🔊</button>
                    <div class="ig-reels-time-display">00:00 / 00:00</div>
                </div>
            </div>
            <div class="ig-reels-timeline-container">
                <div class="ig-reels-timeline-track">
                    <div class="ig-reels-timeline-progress"></div>
                    <div class="ig-reels-timeline-thumb"></div>
                </div>
            </div>
        `;
        
        document.body.appendChild(this.ui);
        
        // Speed controls
        this.ui.querySelectorAll('.ig-reels-speed-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                const speed = parseFloat(btn.dataset.speed);
                if (!isNaN(speed)) {
                    this.setSpeed(speed);
                }
            });
        });
        
        // Mute control
        const muteBtn = this.ui.querySelector('.ig-reels-mute-btn');
        if (muteBtn) {
            muteBtn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                if (this.activeVideo) {
                    this.activeVideo.muted = !this.activeVideo.muted;
                }
            });
        }
        
        // Timeline seeking
        const timeline = this.ui.querySelector('.ig-reels-timeline-container');
        
        const seek = (e) => {
            if (!this.activeVideo) return;
            const rect = timeline.getBoundingClientRect();
            const x = e.clientX - rect.left;
            const percentage = Math.max(0, Math.min(1, x / rect.width));
            
            if (isFinite(this.activeVideo.duration) && this.activeVideo.duration > 0) {
                this.activeVideo.currentTime = percentage * this.activeVideo.duration;
            }
        };
        
        timeline.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            e.stopPropagation();
            this.isDragging = true;
            timeline.setPointerCapture(e.pointerId);
            seek(e);
            this.resetFadeTimeout();
        });
        
        timeline.addEventListener('pointermove', (e) => {
            if (this.isDragging) {
                e.preventDefault();
                e.stopPropagation();
                seek(e);
                this.resetFadeTimeout();
            }
        });
        
        timeline.addEventListener('pointerup', (e) => {
            if (this.isDragging) {
                e.preventDefault();
                e.stopPropagation();
                this.isDragging = false;
                timeline.releasePointerCapture(e.pointerId);
                this.resetFadeTimeout();
            }
        });
        
        this.ui.addEventListener('click', e => e.stopPropagation());
        this.ui.addEventListener('dblclick', e => e.stopPropagation());
        
        this.fadeTimeout = null;
        document.addEventListener('mousemove', (e) => {
            if (this.ui && this.ui.style.display !== 'none') {
                this.resetFadeTimeout();
            }
        });
    }
    
    resetFadeTimeout() {
        if (!this.ui) return;
        this.ui.classList.add('visible');
        clearTimeout(this.fadeTimeout);
        this.fadeTimeout = setTimeout(() => {
            if (!this.isDragging) {
                this.ui.classList.remove('visible');
            }
        }, 2500);
    }
    
    setSpeed(speed) {
        this.playbackSpeed = speed;
        if (this.activeVideo) {
            this.activeVideo.playbackRate = speed;
        }
        this.updateSpeedUI();
        chrome.storage.local.set({ instagramReelsPlaybackSpeed: speed });
        log(`Playback speed set to ${speed}x`);
    }
    
    updateSpeedUI() {
        if (!this.ui) return;
        this.ui.querySelectorAll('.ig-reels-speed-btn').forEach(btn => {
            if (parseFloat(btn.dataset.speed) === this.playbackSpeed) {
                btn.classList.add('active');
            } else {
                btn.classList.remove('active');
            }
        });
    }
    
    updateMuteUI() {
        if (!this.ui || !this.activeVideo) return;
        const muteBtn = this.ui.querySelector('.ig-reels-mute-btn');
        if (muteBtn) {
            muteBtn.textContent = this.activeVideo.muted || this.activeVideo.volume === 0 ? '🔇' : '🔊';
        }
    }
    
    formatTime(seconds) {
        if (!isFinite(seconds) || isNaN(seconds)) return "00:00";
        seconds = Math.floor(seconds);
        const h = Math.floor(seconds / 3600);
        const m = Math.floor((seconds % 3600) / 60);
        const s = seconds % 60;
        if (h > 0) {
            return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
        }
        return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
    }
    
    updateTimeUI() {
        if (!this.ui || !this.activeVideo) return;
        
        const currentTime = this.activeVideo.currentTime || 0;
        const duration = this.activeVideo.duration || 0;
        
        const timeDisplay = this.ui.querySelector('.ig-reels-time-display');
        if (timeDisplay) {
            timeDisplay.textContent = `${this.formatTime(currentTime)} / ${this.formatTime(duration)}`;
        }
        
        const percentage = (duration > 0) ? (currentTime / duration) * 100 : 0;
        const progress = this.ui.querySelector('.ig-reels-timeline-progress');
        const thumb = this.ui.querySelector('.ig-reels-timeline-thumb');
        
        if (progress) progress.style.width = `${percentage}%`;
        if (thumb) thumb.style.left = `${percentage}%`;
    }
    
    setupKeyboardShortcuts() {
        document.addEventListener('keydown', (e) => {
            if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable) return;
            if (!this.activeVideo) return;

            switch (e.key) {
                case '1':
                    this.setSpeed(1);
                    break;
                case '2':
                    this.setSpeed(1.5);
                    break;
                case '3':
                    this.setSpeed(2);
                    break;
                case 'ArrowLeft':
                    this.activeVideo.currentTime = Math.max(0, this.activeVideo.currentTime - 5);
                    this.updateTimeUI();
                    this.resetFadeTimeout();
                    break;
                case 'ArrowRight':
                    if (isFinite(this.activeVideo.duration)) {
                        this.activeVideo.currentTime = Math.min(this.activeVideo.duration, this.activeVideo.currentTime + 5);
                    }
                    this.updateTimeUI();
                    this.resetFadeTimeout();
                    break;
            }
        });
    }
}

new ReelsController();
