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
        this.volume = 1;
        this.lastNonZeroVolume = 1;
        this.isMuted = false;
        this.isVolumeDragging = false;
        this.isVolumeHovered = false;
        this.volumeWheelTimeout = null;
        this.isApplyingAudio = false;
        this.isSyncingNativeMute = false;
        this.lastUserAudioActionAt = 0;
        this.audioSyncAttempts = new WeakMap();
        this.isDownloadHovered = false;
        this.isDownloadMenuOpen = false;
        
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
            "instagramReelsVolume",
            "instagramReelsMuted",
            "instagramBlockNavigation",
            "instagramNavHideCompletely",
            "instagramBlockedNavItems"
        ]);

        this.playbackSpeed = data.instagramReelsPlaybackSpeed || 1;
        if (typeof data.instagramReelsVolume === 'number' && isFinite(data.instagramReelsVolume)) {
            this.volume = Math.max(0, Math.min(1, data.instagramReelsVolume));
            if (this.volume > 0) this.lastNonZeroVolume = this.volume;
        }
        if (typeof data.instagramReelsMuted === 'boolean') {
            this.isMuted = data.instagramReelsMuted;
        } else {
            this.isMuted = this.volume === 0;
        }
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

            if (changes.instagramReelsVolume !== undefined || changes.instagramReelsMuted !== undefined) {
                if (changes.instagramReelsVolume !== undefined) {
                    const newVol = changes.instagramReelsVolume.newValue;
                    if (typeof newVol === 'number' && isFinite(newVol)) {
                        this.volume = Math.max(0, Math.min(1, newVol));
                        if (this.volume > 0) this.lastNonZeroVolume = this.volume;
                    }
                }
                if (changes.instagramReelsMuted !== undefined) {
                    this.isMuted = !!changes.instagramReelsMuted.newValue;
                }
                if (this.activeVideo) {
                    this.applyAudioToVideo(this.activeVideo, { syncNative: false });
                }
                this.updateVolumeUI();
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
        this.setupAudioSyncListeners();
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

    showToast(message, duration = 1800) {
        if (!this.toastElement) {
            this.toastElement = document.createElement('div');
            this.toastElement.className = 'ig-nav-blocked-toast';
            document.body.appendChild(this.toastElement);
        }

        this.toastElement.textContent = message;
        this.toastElement.classList.add('visible');

        clearTimeout(this.toastTimeout);
        this.toastTimeout = setTimeout(() => {
            if (this.toastElement) {
                this.toastElement.classList.remove('visible');
            }
        }, duration);
    }

    showBlockedToast(type) {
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

        this.showToast(`🚫 ${friendlyName} is blocked (Focus Mode)`);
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
        this.applyAudioToVideo(video, { syncNative: true });
        
        if (!this.initializedVideos.has(video)) {
            this.initializedVideos.add(video);
            
            video.addEventListener('loadedmetadata', () => {
                this.updateTimeUI();
                this.applyAudioToVideo(video, { syncNative: false });
            });
            video.addEventListener('durationchange', () => this.updateTimeUI());
            video.addEventListener('timeupdate', () => this.updateTimeUI());
            video.addEventListener('ratechange', () => {
                if (video.playbackRate !== this.playbackSpeed && !this.isDragging) {
                     video.playbackRate = this.playbackSpeed;
                }
            });
            video.addEventListener('play', () => {
                video.playbackRate = this.playbackSpeed;
                this.applyAudioToVideo(video, { syncNative: true });
                this.updateTimeUI();
            });
            video.addEventListener('pause', () => this.updateTimeUI());
            video.addEventListener('volumechange', () => this.handleVideoVolumeChange(video));
        }
        
        this.ui.style.display = 'flex';
        this.updateUIPosition();
        this.updateSpeedUI();
        this.updateTimeUI();
        this.updateVolumeUI();
        this.resetFadeTimeout();
    }
    
    updateUIPosition() {
        if (!this.ui || !this.activeVideo) return;
        const rect = this.activeVideo.getBoundingClientRect();
        
        this.ui.style.position = 'fixed';
        this.ui.style.left = `${rect.left + (rect.width / 2)}px`;
        this.ui.style.top = `${rect.bottom - 75}px`;
        this.ui.style.transform = 'translateX(-50%)';
        this.ui.style.width = `${Math.min(rect.width * 0.92, 420)}px`;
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
                <div class="ig-reels-download-control">
                    <div class="ig-reels-download-menu-wrap">
                        <div class="ig-reels-download-menu" role="menu" aria-label="Download options">
                            <button class="ig-reels-download-option" data-action="reel" type="button" role="menuitem">
                                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                    <rect x="2" y="4" width="20" height="16" rx="2"/>
                                    <polygon points="10 9 15 12 10 15 10 9" fill="currentColor" stroke="none"/>
                                </svg>
                                <span>Download Reel</span>
                            </button>
                            <button class="ig-reels-download-option" data-action="cover" type="button" role="menuitem">
                                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                    <rect x="3" y="3" width="18" height="18" rx="2"/>
                                    <circle cx="8.5" cy="8.5" r="1.5"/>
                                    <polyline points="21 15 16 10 5 21"/>
                                </svg>
                                <span>Download Reel Cover</span>
                            </button>
                            <button class="ig-reels-download-option" data-action="metadata" type="button" role="menuitem">
                                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
                                    <polyline points="14 2 14 8 20 8"/>
                                    <line x1="8" y1="13" x2="16" y2="13"/>
                                    <line x1="8" y1="17" x2="13" y2="17"/>
                                </svg>
                                <span>Download Metadata (.txt)</span>
                            </button>
                        </div>
                    </div>
                    <button class="ig-reels-speed-btn ig-reels-download-btn" type="button" title="Download reel, cover, or metadata" aria-label="Download options" aria-haspopup="menu" aria-expanded="false">
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
                            <polyline points="7 10 12 15 17 10"/>
                            <line x1="12" y1="15" x2="12" y2="3"/>
                        </svg>
                    </button>
                </div>
                <div class="ig-reels-right-controls">
                    <div class="ig-reels-volume-control">
                        <div class="ig-reels-volume-popover-wrap">
                            <div class="ig-reels-volume-popover" role="group" aria-label="Volume control">
                                <button class="ig-reels-volume-step-btn" data-step="-5" type="button" aria-label="Decrease volume">−</button>
                                <div class="ig-reels-volume-bar-container" role="slider" aria-label="Volume" aria-valuemin="0" aria-valuemax="100" aria-valuenow="100" tabindex="0">
                                    <div class="ig-reels-volume-track">
                                        <div class="ig-reels-volume-fill"></div>
                                        <div class="ig-reels-volume-thumb"></div>
                                    </div>
                                </div>
                                <button class="ig-reels-volume-step-btn" data-step="5" type="button" aria-label="Increase volume">+</button>
                                <span class="ig-reels-volume-value">100%</span>
                            </div>
                        </div>
                        <button class="ig-reels-speed-btn ig-reels-mute-btn" type="button" title="Click to mute/unmute · Hover or scroll to adjust volume">
                            <span class="ig-reels-mute-icon">🔊</span>
                            <span class="ig-reels-volume-percent">100%</span>
                        </button>
                    </div>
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
        
        // Volume controls (mute toggle, hover popover, step buttons, drag bar, scroll wheel)
        const volumeControl = this.ui.querySelector('.ig-reels-volume-control');
        const muteBtn = this.ui.querySelector('.ig-reels-mute-btn');
        const volumeBar = this.ui.querySelector('.ig-reels-volume-bar-container');

        if (volumeControl) {
            volumeControl.addEventListener('mouseenter', () => {
                this.isVolumeHovered = true;
                volumeControl.classList.add('open');
                this.resetFadeTimeout();
            });

            volumeControl.addEventListener('mouseleave', () => {
                this.isVolumeHovered = false;
                if (!this.isVolumeDragging) {
                    volumeControl.classList.remove('open');
                }
                this.resetFadeTimeout();
            });

            // Scroll wheel over the mute button, number badge, or popover adjusts volume
            volumeControl.addEventListener('wheel', (e) => {
                e.preventDefault();
                e.stopPropagation();
                const delta = e.deltaY < 0 ? 0.05 : -0.05;
                const current = this.getEffectiveVolume();
                this.setVolume(current + delta, { persist: true });

                volumeControl.classList.add('open');
                clearTimeout(this.volumeWheelTimeout);
                this.volumeWheelTimeout = setTimeout(() => {
                    if (!this.isVolumeHovered && !this.isVolumeDragging) {
                        volumeControl.classList.remove('open');
                    }
                }, 1200);
                this.resetFadeTimeout();
            }, { passive: false });

            volumeControl.addEventListener('click', e => e.stopPropagation());
            volumeControl.addEventListener('dblclick', e => e.stopPropagation());
            volumeControl.addEventListener('mousedown', e => e.stopPropagation());
        }

        if (muteBtn) {
            muteBtn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                if (!this.activeVideo) return;

                if (this.activeVideo.muted || this.activeVideo.volume === 0) {
                    const restore = this.lastNonZeroVolume > 0 ? this.lastNonZeroVolume : 0.5;
                    this.setVolume(restore, { unmute: true, persist: true, syncNative: true });
                } else {
                    if (this.activeVideo.volume > 0) {
                        this.lastNonZeroVolume = this.activeVideo.volume;
                    }
                    this.isMuted = true;
                    this.isApplyingAudio = true;
                    try {
                        this.activeVideo.muted = true;
                    } finally {
                        this.isApplyingAudio = false;
                    }
                    this.syncNativeMuteButton(this.activeVideo, true);
                    this.persistVolume();
                    this.updateVolumeUI();
                }
                this.resetFadeTimeout();
            });
        }

        this.ui.querySelectorAll('.ig-reels-volume-step-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                const step = parseFloat(btn.dataset.step) / 100;
                const current = this.getEffectiveVolume();
                this.setVolume(current + step, { persist: true });
                this.resetFadeTimeout();
            });
        });

        if (volumeBar) {
            const updateVolumeFromPointer = (e, persist = false, syncNative = false) => {
                const rect = volumeBar.getBoundingClientRect();
                if (rect.width <= 0) return;
                const x = e.clientX - rect.left;
                const percentage = Math.max(0, Math.min(1, x / rect.width));
                this.setVolume(percentage, { persist, syncNative });
            };

            volumeBar.addEventListener('pointerdown', (e) => {
                e.preventDefault();
                e.stopPropagation();
                this.isVolumeDragging = true;
                if (volumeControl) volumeControl.classList.add('open');
                volumeBar.setPointerCapture(e.pointerId);
                updateVolumeFromPointer(e, false, false);
                this.resetFadeTimeout();
            });

            volumeBar.addEventListener('pointermove', (e) => {
                if (this.isVolumeDragging) {
                    e.preventDefault();
                    e.stopPropagation();
                    updateVolumeFromPointer(e, false, false);
                    this.resetFadeTimeout();
                }
            });

            const stopVolumeDrag = (e) => {
                if (this.isVolumeDragging) {
                    e.preventDefault();
                    e.stopPropagation();
                    this.isVolumeDragging = false;
                    if (volumeBar.hasPointerCapture(e.pointerId)) {
                        volumeBar.releasePointerCapture(e.pointerId);
                    }
                    this.persistVolume();
                    if (this.activeVideo) {
                        this.syncNativeMuteButton(this.activeVideo, this.activeVideo.muted);
                    }
                    if (!this.isVolumeHovered && volumeControl) {
                        volumeControl.classList.remove('open');
                    }
                    this.resetFadeTimeout();
                }
            };

            volumeBar.addEventListener('pointerup', stopVolumeDrag);
            volumeBar.addEventListener('pointercancel', stopVolumeDrag);
        }
        
        // Download menu (Download Reel, Download Reel Cover, Download Metadata .txt)
        const downloadControl = this.ui.querySelector('.ig-reels-download-control');
        const downloadBtn = this.ui.querySelector('.ig-reels-download-btn');

        const setDownloadMenuOpen = (open) => {
            this.isDownloadMenuOpen = open;
            if (downloadControl) downloadControl.classList.toggle('open', open);
            if (downloadBtn) downloadBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
        };

        if (downloadControl) {
            downloadControl.addEventListener('mouseenter', () => {
                this.isDownloadHovered = true;
                downloadControl.classList.add('open');
                if (downloadBtn) downloadBtn.setAttribute('aria-expanded', 'true');
                this.resetFadeTimeout();
            });

            downloadControl.addEventListener('mouseleave', () => {
                this.isDownloadHovered = false;
                if (!this.isDownloadMenuOpen) {
                    downloadControl.classList.remove('open');
                    if (downloadBtn) downloadBtn.setAttribute('aria-expanded', 'false');
                }
                this.resetFadeTimeout();
            });

            downloadControl.addEventListener('click', e => e.stopPropagation());
            downloadControl.addEventListener('dblclick', e => e.stopPropagation());
            downloadControl.addEventListener('mousedown', e => e.stopPropagation());
        }

        if (downloadBtn) {
            downloadBtn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                setDownloadMenuOpen(!this.isDownloadMenuOpen);
                this.resetFadeTimeout();
            });
        }

        this.ui.querySelectorAll('.ig-reels-download-option').forEach(option => {
            option.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                const action = option.dataset.action;
                setDownloadMenuOpen(false);
                if (downloadControl) downloadControl.classList.remove('open');

                if (action === 'reel') {
                    this.downloadReel(downloadBtn);
                } else if (action === 'cover') {
                    this.downloadThumbnail(downloadBtn);
                } else if (action === 'metadata') {
                    this.downloadMetadata(downloadBtn);
                }
                this.resetFadeTimeout();
            });
        });

        document.addEventListener('click', (e) => {
            if (this.isDownloadMenuOpen && downloadControl && !downloadControl.contains(e.target)) {
                setDownloadMenuOpen(false);
            }
        });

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
            if (!this.isDragging && !this.isVolumeDragging && !this.isVolumeHovered && !this.isDownloadHovered && !this.isDownloadMenuOpen) {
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
    
    hasUserActivation() {
        if (navigator.userActivation) {
            return !!navigator.userActivation.hasBeenActive;
        }
        return true;
    }

    getNativeMuteState(btn) {
        if (!btn || !(btn instanceof Element)) return null;

        const labels = [];
        // Instagram often places the live state ("Audio is muted" / "Audio is playing") on the inner SVG or title
        btn.querySelectorAll('svg[aria-label], title').forEach(el => {
            const val = el.tagName.toLowerCase() === 'title' ? el.textContent : el.getAttribute('aria-label');
            if (val) labels.push(val.trim().toLowerCase());
        });
        const btnLabel = (btn.getAttribute('aria-label') || '').trim().toLowerCase();
        if (btnLabel) labels.push(btnLabel);

        for (const label of labels) {
            if (/audio is muted|sound is muted|unmute|\bmuted\b/.test(label)) return true;
            if (/audio is playing|audio is unmuted|sound is on|\bmute\b/.test(label)) return false;
        }
        return null;
    }

    isNativeMuteButtonElement(el) {
        if (!el || !(el instanceof Element)) return false;
        if (el.closest('.ig-reels-controller')) return false;
        const btn = el.closest('button, [role="button"]');
        if (!btn) return false;
        const state = this.getNativeMuteState(btn);
        if (state !== null) return true;
        const btnLabel = (btn.getAttribute('aria-label') || '').toLowerCase();
        return btnLabel.includes('toggle audio') || btnLabel.includes('audio');
    }

    findNativeMuteButton(video) {
        if (!video) return null;
        let node = video.parentElement;

        for (let i = 0; i < 8 && node && node !== document.body; i++) {
            if (node.querySelectorAll('video').length > 1) break;

            const buttons = node.querySelectorAll('button, [role="button"]');
            for (const btn of buttons) {
                if (btn.closest('.ig-reels-controller')) continue;
                const state = this.getNativeMuteState(btn);
                if (state !== null) return btn;
            }
            node = node.parentElement;
        }
        return null;
    }

    syncNativeMuteButton(video, targetMuted) {
        if (!video || this.isSyncingNativeMute) return false;
        const nativeBtn = this.findNativeMuteButton(video);
        if (!nativeBtn) return false;

        const nativeMuted = this.getNativeMuteState(nativeBtn);
        if (nativeMuted === null || nativeMuted === targetMuted) return false;

        this.isSyncingNativeMute = true;
        try {
            nativeBtn.click();
            // Ensure the actual video state matches targetMuted even if React updates asynchronously
            this.isApplyingAudio = true;
            try {
                video.muted = targetMuted;
                if (!targetMuted && this.volume > 0) {
                    video.volume = this.volume;
                }
            } finally {
                this.isApplyingAudio = false;
            }
            return true;
        } catch (err) {
            log("Native mute sync failed:", err);
            return false;
        } finally {
            setTimeout(() => {
                this.isSyncingNativeMute = false;
            }, 80);
        }
    }

    applyAudioToVideo(video, { syncNative = false } = {}) {
        if (!video || this.isApplyingAudio) return;

        const targetMuted = this.isMuted || this.volume === 0;
        const canUnmute = this.hasUserActivation();

        this.isApplyingAudio = true;
        try {
            if (video.volume !== this.volume) {
                video.volume = this.volume;
            }
            if (targetMuted) {
                if (!video.muted) video.muted = true;
            } else if (canUnmute && video.muted) {
                video.muted = false;
            }
        } finally {
            this.isApplyingAudio = false;
        }

        if (syncNative && (targetMuted || canUnmute)) {
            this.syncNativeMuteButton(video, targetMuted);
        }

        if (video === this.activeVideo) {
            this.updateVolumeUI();
        }
    }

    handleVideoVolumeChange(video) {
        if (this.isApplyingAudio || this.isSyncingNativeMute) {
            if (video === this.activeVideo) this.updateVolumeUI();
            return;
        }
        if (video !== this.activeVideo) return;

        const recentlyTriggeredByUser = (Date.now() - this.lastUserAudioActionAt) < 700;

        if (recentlyTriggeredByUser) {
            // User changed mute/volume via Instagram's native button or 'M' shortcut
            const newMuted = video.muted || video.volume === 0;
            this.isMuted = newMuted;
            if (video.volume > 0) {
                const rounded = Math.round(video.volume * 100) / 100;
                this.volume = rounded;
                this.lastNonZeroVolume = rounded;
            }
            this.persistVolume();
            this.updateVolumeUI();
            return;
        }

        // Instagram silently reset video.muted (common on SPA mount/re-render): restore user's preference
        const targetMuted = this.isMuted || this.volume === 0;
        const attempts = this.audioSyncAttempts.get(video) || 0;

        if (!targetMuted && video.muted && this.hasUserActivation() && attempts < 6) {
            this.audioSyncAttempts.set(video, attempts + 1);
            this.applyAudioToVideo(video, { syncNative: true });
            return;
        }

        if (Math.abs(video.volume - this.volume) > 0.01 && attempts < 6) {
            this.audioSyncAttempts.set(video, attempts + 1);
            this.applyAudioToVideo(video, { syncNative: false });
            return;
        }

        this.updateVolumeUI();
    }

    setupAudioSyncListeners() {
        // Track user clicks on Instagram's native mute button & first tab gesture for autoplay unmute
        window.addEventListener('click', (e) => {
            if (this.isSyncingNativeMute) return;
            if (e.target instanceof Element && e.target.closest('.ig-reels-controller')) return;

            if (this.isNativeMuteButtonElement(e.target)) {
                this.lastUserAudioActionAt = Date.now();
                return;
            }

            // First real user interaction on the tab: sync saved unmuted state if active video was held muted by autoplay policy
            if (this.activeVideo && !this.isMuted && this.volume > 0 && this.activeVideo.muted) {
                this.applyAudioToVideo(this.activeVideo, { syncNative: true });
            }
        }, true);

        // Instagram's 'M' keyboard shortcut toggles audio
        window.addEventListener('keydown', (e) => {
            if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable) return;
            if (e.key === 'm' || e.key === 'M') {
                this.lastUserAudioActionAt = Date.now();
            }
        }, true);
    }

    getEffectiveVolume() {
        if (this.activeVideo) {
            return this.activeVideo.muted ? 0 : Math.max(0, Math.min(1, this.activeVideo.volume));
        }
        return this.isMuted ? 0 : this.volume;
    }

    setVolume(value, { unmute = true, persist = false, syncNative = true } = {}) {
        const clamped = Math.max(0, Math.min(1, Math.round(value * 100) / 100));
        this.volume = clamped;
        if (clamped > 0) {
            this.lastNonZeroVolume = clamped;
        }

        const shouldMute = clamped === 0 ? true : (unmute ? false : this.isMuted);
        this.isMuted = shouldMute;

        if (this.activeVideo) {
            this.isApplyingAudio = true;
            try {
                this.activeVideo.volume = clamped;
                this.activeVideo.muted = shouldMute;
            } finally {
                this.isApplyingAudio = false;
            }

            if (syncNative) {
                this.syncNativeMuteButton(this.activeVideo, shouldMute);
            }
        }

        this.updateVolumeUI();

        if (persist) {
            this.persistVolume();
        }
    }

    persistVolume() {
        chrome.storage.local.set({
            instagramReelsVolume: this.volume,
            instagramReelsMuted: this.isMuted
        });
    }

    updateVolumeUI() {
        if (!this.ui) return;
        const effectiveVolume = this.getEffectiveVolume();
        const percent = Math.round(effectiveVolume * 100);

        const iconEl = this.ui.querySelector('.ig-reels-mute-icon');
        if (iconEl) {
            iconEl.textContent = percent === 0 ? '🔇' : (percent < 50 ? '🔉' : '🔊');
        }

        const percentBadge = this.ui.querySelector('.ig-reels-volume-percent');
        if (percentBadge) {
            percentBadge.textContent = `${percent}%`;
        }

        const popoverValue = this.ui.querySelector('.ig-reels-volume-value');
        if (popoverValue) {
            popoverValue.textContent = `${percent}%`;
        }

        const fill = this.ui.querySelector('.ig-reels-volume-fill');
        const thumb = this.ui.querySelector('.ig-reels-volume-thumb');
        const slider = this.ui.querySelector('.ig-reels-volume-bar-container');

        if (fill) fill.style.width = `${percent}%`;
        if (thumb) thumb.style.left = `${percent}%`;
        if (slider) slider.setAttribute('aria-valuenow', String(percent));
    }
    
    getReelShortcode(video) {
        const pathMatch = window.location.pathname.match(/\/(?:reel|reels|p)\/([A-Za-z0-9_-]+)/);
        if (pathMatch) return pathMatch[1];

        if (video) {
            let node = video.parentElement;
            for (let i = 0; i < 6 && node && node !== document.body; i++) {
                const videosInScope = node.querySelectorAll('video').length;
                if (videosInScope > 1) break;

                const link = node.querySelector('a[href*="/reel/"], a[href*="/p/"]');
                if (link) {
                    const hrefMatch = (link.getAttribute('href') || '').match(/\/(?:reel|p)\/([A-Za-z0-9_-]+)/);
                    if (hrefMatch) return hrefMatch[1];
                }
                node = node.parentElement;
            }
        }

        return null;
    }

    findThumbnailUrl(video) {
        if (!video) return null;

        // 1. Direct video poster attribute
        const poster = video.getAttribute('poster') || video.poster;
        if (poster && /^https?:\/\//i.test(poster)) {
            return poster;
        }

        // 2. Cover image inside the same single-video container
        const videoRect = video.getBoundingClientRect();
        let bestImgUrl = null;
        let bestScore = 0;
        let node = video.parentElement;

        for (let i = 0; i < 6 && node && node !== document.body; i++) {
            if (node.querySelectorAll('video').length > 1) break;

            const imgs = node.querySelectorAll('img');
            for (const img of imgs) {
                const src = img.currentSrc || img.getAttribute('src') || '';
                if (!src || !/^https?:\/\//i.test(src)) continue;

                const alt = (img.getAttribute('alt') || '').toLowerCase();
                if (alt.includes('profile picture')) continue;

                const natW = img.naturalWidth || 0;
                const natH = img.naturalHeight || 0;
                if (natW > 0 && natW < 150) continue;

                const r = img.getBoundingClientRect();
                if (r.width > 0 && r.height > 0 && r.width < 120) continue;

                const overlapW = Math.max(0, Math.min(r.right, videoRect.right) - Math.max(r.left, videoRect.left));
                const overlapH = Math.max(0, Math.min(r.bottom, videoRect.bottom) - Math.max(r.top, videoRect.top));
                const overlapArea = overlapW * overlapH;

                const area = (natW * natH) || (r.width * r.height) || 1;
                const score = overlapArea > 0 ? overlapArea * 10 + area : area;

                if (score > bestScore) {
                    bestScore = score;
                    bestImgUrl = src;
                }
            }

            if (bestImgUrl) return bestImgUrl;
            node = node.parentElement;
        }

        // 3. Page metadata on direct reel/post pages
        if (/^\/(?:reel|reels|p)\//i.test(window.location.pathname)) {
            const ogImage = document.querySelector('meta[property="og:image"], meta[name="twitter:image"]');
            const content = ogImage?.getAttribute('content') || '';
            if (content && /^https?:\/\//i.test(content)) {
                return content;
            }
        }

        return null;
    }

    getExtensionFromUrl(url) {
        try {
            const pathname = new URL(url).pathname.toLowerCase();
            if (pathname.endsWith('.png')) return 'png';
            if (pathname.endsWith('.webp')) return 'webp';
            if (pathname.endsWith('.jpeg')) return 'jpg';
            if (pathname.endsWith('.jpg')) return 'jpg';
        } catch (_) {
            // Ignore URL parse error
        }
        return 'jpg';
    }

    triggerBlobDownload(blob, filename) {
        const blobUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = filename;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
    }

    async captureVideoFrameAsBlob(video) {
        if (!video || !video.videoWidth || !video.videoHeight) return null;
        try {
            const canvas = document.createElement('canvas');
            canvas.width = video.videoWidth;
            canvas.height = video.videoHeight;
            const ctx = canvas.getContext('2d');
            if (!ctx) return null;
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

            return await new Promise((resolve) => {
                try {
                    canvas.toBlob((blob) => resolve(blob), 'image/png');
                } catch (_) {
                    resolve(null);
                }
            });
        } catch (_) {
            return null;
        }
    }

    downloadViaBackground(url, filename) {
        return new Promise((resolve) => {
            if (!chrome.runtime?.sendMessage) {
                resolve({ ok: false, error: 'Runtime unavailable' });
                return;
            }
            try {
                chrome.runtime.sendMessage({ action: 'downloadFile', url, filename }, (response) => {
                    if (chrome.runtime.lastError) {
                        resolve({ ok: false, error: chrome.runtime.lastError.message });
                        return;
                    }
                    resolve(response || { ok: false, error: 'No response' });
                });
            } catch (err) {
                resolve({ ok: false, error: err?.message || 'Send failed' });
            }
        });
    }

    decodeEscapedUrl(raw) {
        if (!raw || typeof raw !== 'string') return null;
        const decoded = raw
            .replace(/\\u0026/gi, '&')
            .replace(/\\u0025/gi, '%')
            .replace(/\\\//g, '/')
            .replace(/&amp;/gi, '&')
            .trim();
        return /^https?:\/\//i.test(decoded) ? decoded : null;
    }

    isDirectProgressiveVideoUrl(url) {
        if (!url || typeof url !== 'string' || !/^https?:\/\//i.test(url)) return false;
        // Skip chunked DASH segments that only contain partial video without audio
        if (/[?&](bytestart|byteend)=/i.test(url)) return false;
        return true;
    }

    extractMediaNodeFromJson(root, shortcode) {
        if (!root || typeof root !== 'object') return null;
        const stack = [root];
        const visited = new WeakSet();
        let steps = 0;
        const maxSteps = 25000;

        while (stack.length && steps < maxSteps) {
            steps++;
            const node = stack.pop();
            if (!node || typeof node !== 'object' || visited.has(node)) continue;
            visited.add(node);

            if (Array.isArray(node)) {
                for (let i = node.length - 1; i >= 0; i--) {
                    if (node[i] && typeof node[i] === 'object') stack.push(node[i]);
                }
                continue;
            }

            const code = node.code || node.shortcode;
            const hasMediaHint = node.video_versions || node.video_url || node.playable_url || node.caption || node.image_versions2;
            if (shortcode && code === shortcode && hasMediaHint) {
                return node;
            }

            for (const key of Object.keys(node)) {
                const val = node[key];
                if (val && typeof val === 'object') {
                    stack.push(val);
                }
            }
        }
        return null;
    }

    pickBestVideoUrlFromNode(node) {
        if (!node || typeof node !== 'object') return null;

        if (Array.isArray(node.video_versions) && node.video_versions.length > 0) {
            const sorted = [...node.video_versions]
                .filter(v => v && this.isDirectProgressiveVideoUrl(v.url))
                .sort((a, b) => ((b.width || 0) * (b.height || 0)) - ((a.width || 0) * (a.height || 0)));
            if (sorted[0]?.url) return sorted[0].url;
        }

        for (const candidate of [node.video_url, node.playable_url_quality_hd, node.playable_url]) {
            const decoded = this.decodeEscapedUrl(candidate);
            if (this.isDirectProgressiveVideoUrl(decoded)) return decoded;
        }

        return null;
    }

    pickBestCoverUrlFromNode(node) {
        if (!node || typeof node !== 'object') return null;
        const candidates = node.image_versions2?.candidates;
        if (Array.isArray(candidates) && candidates.length > 0) {
            const sorted = [...candidates]
                .filter(c => c && typeof c.url === 'string' && /^https?:\/\//i.test(c.url))
                .sort((a, b) => ((b.width || 0) * (b.height || 0)) - ((a.width || 0) * (a.height || 0)));
            if (sorted[0]?.url) return sorted[0].url;
        }
        for (const candidate of [node.display_url, node.thumbnail_src]) {
            const decoded = this.decodeEscapedUrl(candidate);
            if (decoded) return decoded;
        }
        return null;
    }

    normalizeMediaNode(node) {
        if (!node || typeof node !== 'object') return null;

        const rawId = node.pk || node.id || null;
        const mediaId = rawId ? String(rawId).split('_')[0] : null;
        const shortcode = node.code || node.shortcode || null;
        const user = node.user || node.owner || null;
        const caption = node.caption?.text
            ?? node.edge_media_to_caption?.edges?.[0]?.node?.text
            ?? null;

        const takenAtUnix = node.taken_at ?? node.taken_at_timestamp ?? null;
        const takenAt = (typeof takenAtUnix === 'number' && isFinite(takenAtUnix))
            ? new Date(takenAtUnix * 1000).toISOString()
            : null;

        const musicInfo = node.clips_metadata?.music_info?.music_asset_info;
        const origSound = node.clips_metadata?.original_sound_info;
        let audioTitle = null;
        let audioArtist = null;
        if (musicInfo) {
            audioTitle = musicInfo.title || null;
            audioArtist = musicInfo.display_artist || null;
        } else if (origSound) {
            audioTitle = origSound.original_audio_title || 'Original audio';
            audioArtist = origSound.ig_artist?.username ? `@${origSound.ig_artist.username}` : null;
        }

        return {
            mediaId,
            shortcode,
            videoUrl: this.pickBestVideoUrlFromNode(node),
            coverUrl: this.pickBestCoverUrlFromNode(node),
            caption,
            username: user?.username || null,
            fullName: user?.full_name || null,
            isVerified: typeof user?.is_verified === 'boolean' ? user.is_verified : null,
            likeCount: node.like_count ?? node.edge_media_preview_like?.count ?? null,
            commentCount: node.comment_count ?? node.edge_media_to_comment?.count ?? null,
            viewCount: node.play_count ?? node.view_count ?? node.video_view_count ?? null,
            takenAt,
            audioTitle,
            audioArtist,
            duration: typeof node.video_duration === 'number' ? node.video_duration : null,
            width: node.original_width ?? node.dimensions?.width ?? null,
            height: node.original_height ?? node.dimensions?.height ?? null
        };
    }

    findEmbeddedMediaInfo(shortcode) {
        if (!shortcode) return null;
        const scripts = document.querySelectorAll('script[type="application/json"], script:not([src])');
        for (const script of scripts) {
            const text = script.textContent || '';
            if (!text.includes(shortcode)) continue;
            if (script.type === 'application/json' || text.trim().startsWith('{')) {
                try {
                    const parsed = JSON.parse(text);
                    const node = this.extractMediaNodeFromJson(parsed, shortcode);
                    if (node) return this.normalizeMediaNode(node);
                } catch (_) {
                    // Skip non-JSON script
                }
            }
        }
        return null;
    }

    findMediaIdFromMeta() {
        const iosUrl = document.querySelector('meta[property="al:ios:url"]')?.getAttribute('content') || '';
        const match = iosUrl.match(/media\?id=(\d+)/);
        if (match) return match[1];
        const androidUrl = document.querySelector('meta[property="al:android:url"]')?.getAttribute('content') || '';
        const matchA = androidUrl.match(/media\?id=(\d+)/);
        return matchA ? matchA[1] : null;
    }

    extractVideoUrlFromHtml(html) {
        if (!html || typeof html !== 'string') return null;

        const patterns = [
            /"video_versions"\s*:\s*\[\s*\{[^}]*?"url"\s*:\s*"([^"]+)"/,
            /"video_url"\s*:\s*"([^"]+)"/,
            /"playable_url_quality_hd"\s*:\s*"([^"]+)"/,
            /"playable_url"\s*:\s*"([^"]+)"/,
            /<meta[^>]+property="og:video(?::secure_url)?"[^>]+content="([^"]+)"/i
        ];

        for (const regex of patterns) {
            const match = html.match(regex);
            if (match && match[1]) {
                const decoded = this.decodeEscapedUrl(match[1]);
                if (this.isDirectProgressiveVideoUrl(decoded)) return decoded;
            }
        }
        return null;
    }

    async fetchReelApiInfo(shortcode, knownMediaId = null) {
        const headers = { 'X-IG-App-ID': '936619743392459' };

        let mediaId = knownMediaId;
        if (!mediaId && /^\/(?:reel|reels|p)\//i.test(window.location.pathname)) {
            mediaId = this.findMediaIdFromMeta();
        }

        // Try Instagram's authenticated web info endpoint if we have a media ID
        if (mediaId) {
            try {
                const res = await fetch(`https://www.instagram.com/api/v1/media/${mediaId}/info/`, {
                    credentials: 'include',
                    headers
                });
                if (res.ok) {
                    const json = await res.json();
                    const item = json?.items?.[0];
                    if (item) return this.normalizeMediaNode(item);
                }
            } catch (err) {
                log("Media info API lookup failed:", err);
            }
        }

        // Fallback: fetch the reel page HTML and extract video/media metadata
        if (shortcode) {
            try {
                const res = await fetch(`https://www.instagram.com/reel/${encodeURIComponent(shortcode)}/`, {
                    credentials: 'include'
                });
                if (res.ok) {
                    const html = await res.text();
                    const idMatch = html.match(/"media_id"\s*:\s*"(\d+)"/) || html.match(/instagram:\/\/media\?id=(\d+)/);
                    const fetchedId = idMatch ? idMatch[1] : null;
                    const videoUrl = this.extractVideoUrlFromHtml(html);

                    if (fetchedId && !videoUrl) {
                        const infoRes = await fetch(`https://www.instagram.com/api/v1/media/${fetchedId}/info/`, {
                            credentials: 'include',
                            headers
                        });
                        if (infoRes.ok) {
                            const json = await infoRes.json();
                            const item = json?.items?.[0];
                            if (item) return this.normalizeMediaNode(item);
                        }
                    }

                    if (videoUrl || fetchedId) {
                        return { mediaId: fetchedId, shortcode, videoUrl };
                    }
                }
            } catch (err) {
                log("Reel page fetch failed:", err);
            }
        }

        return null;
    }

    async findReelVideoUrl(video, shortcode) {
        if (!video) return null;

        // 1. Direct non-blob video element source
        const directSources = [
            video.currentSrc,
            video.getAttribute('src'),
            ...Array.from(video.querySelectorAll('source')).map(s => s.getAttribute('src'))
        ];
        for (const src of directSources) {
            if (this.isDirectProgressiveVideoUrl(src)) return src;
        }

        // 2. Embedded JSON scripts already in the DOM
        const embedded = this.findEmbeddedMediaInfo(shortcode);
        if (embedded?.videoUrl) return embedded.videoUrl;

        // 3. Same-origin API / reel HTML lookup
        const fetched = await this.fetchReelApiInfo(shortcode, embedded?.mediaId || null);
        if (fetched?.videoUrl) return fetched.videoUrl;

        return null;
    }

    async downloadReel(btn) {
        const video = this.activeVideo;
        if (!video) {
            this.showToast('⚠️ No active reel found');
            return;
        }

        if (btn) btn.classList.add('is-busy');
        this.showToast('⏳ Finding reel video...', 2000);

        const shortcode = this.getReelShortcode(video);
        const filename = shortcode
            ? `ig-reel-${shortcode}.mp4`
            : `ig-reel-${Date.now()}.mp4`;

        try {
            const videoUrl = await this.findReelVideoUrl(video, shortcode);
            if (!videoUrl) {
                this.showToast('⚠️ Direct MP4 URL unavailable for this reel');
                return;
            }

            const result = await this.downloadViaBackground(videoUrl, filename);
            if (result.ok) {
                this.showToast('🎬 Reel download started');
                if (btn) {
                    btn.classList.add('success');
                    setTimeout(() => btn.classList.remove('success'), 1400);
                }
            } else {
                log("Reel download failed:", result.error);
                this.showToast('⚠️ Failed to download reel');
            }
        } finally {
            if (btn) btn.classList.remove('is-busy');
        }
    }

    extractDomMetadata(video) {
        const reservedPaths = new Set([
            'reel', 'reels', 'p', 'explore', 'direct', 'stories',
            'audio', 'accounts', 'about', 'legal', 'developer', 'tv', 'tags'
        ]);

        let username = null;
        let audioTitle = null;
        let audioUrl = null;
        let postedAt = null;
        let postedText = null;
        let caption = null;

        if (video) {
            let scope = video.parentElement;
            let bestScope = scope;

            for (let i = 0; i < 8 && scope && scope !== document.body; i++) {
                if (scope.querySelectorAll('video').length > 1) break;
                bestScope = scope;
                scope = scope.parentElement;
            }

            if (bestScope) {
                // Username from first valid single-segment profile link
                const links = bestScope.querySelectorAll('a[href^="/"]');
                for (const a of links) {
                    const href = a.getAttribute('href') || '';
                    const parts = href.split('?')[0].split('/').filter(Boolean);
                    if (parts.length === 1 && !reservedPaths.has(parts[0].toLowerCase())) {
                        username = parts[0];
                        break;
                    }
                }

                // Audio link
                const audioLink = bestScope.querySelector('a[href*="/reels/audio/"], a[href*="/audio/"]');
                if (audioLink) {
                    audioTitle = (audioLink.innerText || audioLink.textContent || '').trim() || null;
                    const href = audioLink.getAttribute('href') || '';
                    if (href) {
                        audioUrl = href.startsWith('http') ? href : `https://www.instagram.com${href}`;
                    }
                }

                // Timestamp
                const timeEl = bestScope.querySelector('time');
                if (timeEl) {
                    postedAt = timeEl.getAttribute('datetime') || null;
                    postedText = (timeEl.innerText || timeEl.textContent || '').trim() || null;
                }

                // Caption from heading or longest meaningful text block
                const h1 = bestScope.querySelector('h1');
                if (h1 && (h1.innerText || '').trim()) {
                    caption = h1.innerText.trim();
                } else {
                    let longest = '';
                    bestScope.querySelectorAll('span, div[dir="auto"]').forEach(el => {
                        if (el.children.length > 3) return;
                        if (el.closest('.ig-reels-controller') || el.closest('button')) return;
                        const txt = (el.innerText || '').trim();
                        if (txt.length > longest.length && txt.length >= 12 && txt.length <= 2200) {
                            longest = txt;
                        }
                    });
                    if (longest) caption = longest;
                }
            }
        }

        // Fallback to OG metadata on direct reel/post URLs
        let ogTitle = null;
        let ogDescription = null;
        if (/^\/(?:reel|reels|p)\//i.test(window.location.pathname)) {
            ogTitle = document.querySelector('meta[property="og:title"]')?.getAttribute('content') || null;
            ogDescription = document.querySelector('meta[property="og:description"]')?.getAttribute('content') || null;
            if (!caption && ogDescription) caption = ogDescription;
        }

        return { username, audioTitle, audioUrl, postedAt, postedText, caption, ogTitle, ogDescription };
    }

    async downloadMetadata(btn) {
        const video = this.activeVideo;
        if (!video) {
            this.showToast('⚠️ No active reel found');
            return;
        }

        if (btn) btn.classList.add('is-busy');

        try {
            const shortcode = this.getReelShortcode(video);
            const domMeta = this.extractDomMetadata(video);
            const embedded = this.findEmbeddedMediaInfo(shortcode);
            let richMeta = embedded;

            if (!richMeta && shortcode) {
                richMeta = await this.fetchReelApiInfo(shortcode, null);
            }

            const username = richMeta?.username || domMeta.username || 'N/A';
            const profileUrl = username !== 'N/A' ? `https://www.instagram.com/${username}/` : 'N/A';
            const reelUrl = shortcode
                ? `https://www.instagram.com/reel/${shortcode}/`
                : window.location.href;
            const caption = richMeta?.caption || domMeta.caption || '';
            const hashtags = Array.from(new Set(caption.match(/#[\w.]+/g) || []));
            const mentions = Array.from(new Set(caption.match(/@[\w.]+/g) || []));
            const coverUrl = richMeta?.coverUrl || this.findThumbnailUrl(video) || 'N/A';
            const videoUrl = richMeta?.videoUrl
                || (this.isDirectProgressiveVideoUrl(video.currentSrc) ? video.currentSrc : null)
                || 'N/A';

            const audioLine = richMeta?.audioTitle
                ? `${richMeta.audioTitle}${richMeta.audioArtist ? ` — ${richMeta.audioArtist}` : ''}`
                : (domMeta.audioTitle || 'N/A');

            const width = video.videoWidth || richMeta?.width || 0;
            const height = video.videoHeight || richMeta?.height || 0;
            const durationSec = (isFinite(video.duration) && video.duration > 0)
                ? video.duration
                : (richMeta?.duration || 0);

            const lines = [
                '============================================================',
                'INSTAGRAM REEL METADATA',
                '============================================================',
                `Exported At     : ${new Date().toISOString()}`,
                `Shortcode       : ${shortcode || 'N/A'}`,
                `Media ID        : ${richMeta?.mediaId || 'N/A'}`,
                `Reel URL        : ${reelUrl}`,
                '',
                '--- AUTHOR ---',
                `Username        : ${username !== 'N/A' ? '@' + username : 'N/A'}`,
                `Full Name       : ${richMeta?.fullName || 'N/A'}`,
                `Verified        : ${richMeta?.isVerified === null || richMeta?.isVerified === undefined ? 'N/A' : (richMeta.isVerified ? 'Yes' : 'No')}`,
                `Profile URL     : ${profileUrl}`,
                '',
                '--- POST & ENGAGEMENT ---',
                `Posted At       : ${richMeta?.takenAt || domMeta.postedAt || domMeta.postedText || 'N/A'}`,
                `Likes           : ${richMeta?.likeCount ?? 'N/A'}`,
                `Comments        : ${richMeta?.commentCount ?? 'N/A'}`,
                `Views / Plays   : ${richMeta?.viewCount ?? 'N/A'}`,
                '',
                '--- AUDIO ---',
                `Track / Audio   : ${audioLine}`,
                `Audio URL       : ${domMeta.audioUrl || 'N/A'}`,
                '',
                '--- MEDIA DETAILS ---',
                `Resolution      : ${width && height ? `${width}x${height}` : 'N/A'}`,
                `Duration        : ${durationSec ? `${this.formatTime(durationSec)} (${durationSec.toFixed(2)}s)` : 'N/A'}`,
                `Current Speed   : ${this.playbackSpeed}x`,
                `Cover URL       : ${coverUrl}`,
                `Video URL       : ${videoUrl}`,
                '',
                '--- CAPTION ---',
                caption || '(No caption found)',
                '',
                '--- HASHTAGS ---',
                hashtags.length ? hashtags.join(' ') : '(None)',
                '',
                '--- MENTIONS ---',
                mentions.length ? mentions.join(' ') : '(None)',
                ''
            ];

            if (domMeta.ogTitle) {
                lines.push('--- PAGE OG TITLE ---', domMeta.ogTitle, '');
            }

            const filename = shortcode
                ? `ig-reel-${shortcode}-metadata.txt`
                : `ig-reel-${Date.now()}-metadata.txt`;

            const blob = new Blob([lines.join('\r\n')], { type: 'text/plain;charset=utf-8' });
            this.triggerBlobDownload(blob, filename);

            this.showToast('📄 Metadata saved (.txt)');
            if (btn) {
                btn.classList.add('success');
                setTimeout(() => btn.classList.remove('success'), 1400);
            }
        } catch (err) {
            log("Metadata export failed:", err);
            this.showToast('⚠️ Failed to export metadata');
        } finally {
            if (btn) btn.classList.remove('is-busy');
        }
    }

    async downloadThumbnail(btn) {
        const video = this.activeVideo;
        if (!video) {
            this.showToast('⚠️ No active reel found');
            return;
        }

        if (btn) btn.classList.add('is-busy');

        const shortcode = this.getReelShortcode(video);
        const baseName = shortcode
            ? `ig-reel-${shortcode}-thumbnail`
            : `ig-reel-${Date.now()}-thumbnail`;

        let succeeded = false;
        let usedFrameFallback = false;

        try {
            // Method 1: Actual thumbnail URL (poster, cover image, or og:image)
            const thumbUrl = this.findThumbnailUrl(video);
            if (thumbUrl) {
                const ext = this.getExtensionFromUrl(thumbUrl);
                const filename = `${baseName}.${ext}`;

                const bgResult = await this.downloadViaBackground(thumbUrl, filename);
                if (bgResult.ok) {
                    succeeded = true;
                } else {
                    log("Background download failed, trying fetch:", bgResult.error);
                    try {
                        const res = await fetch(thumbUrl);
                        if (res.ok) {
                            const blob = await res.blob();
                            this.triggerBlobDownload(blob, filename);
                            succeeded = true;
                        }
                    } catch (err) {
                        log("Fetch thumbnail fallback failed:", err);
                    }
                }
            }

            // Method 2: Capture current video frame (works for MSE blob: videos)
            if (!succeeded) {
                const frameBlob = await this.captureVideoFrameAsBlob(video);
                if (frameBlob) {
                    this.triggerBlobDownload(frameBlob, `${baseName}-frame.png`);
                    succeeded = true;
                    usedFrameFallback = true;
                }
            }

            if (succeeded) {
                this.showToast(usedFrameFallback ? '📸 Reel frame downloaded' : '🖼️ Thumbnail downloaded');
                if (btn) {
                    btn.classList.add('success');
                    setTimeout(() => btn.classList.remove('success'), 1400);
                }
            } else {
                this.showToast('⚠️ Could not find reel thumbnail');
            }
        } finally {
            if (btn) btn.classList.remove('is-busy');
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
