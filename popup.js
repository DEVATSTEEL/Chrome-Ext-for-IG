document.addEventListener('DOMContentLoaded', async () => {
    // ----------------------------------------------------
    // Speed Controls
    // ----------------------------------------------------
    const speedButtons = document.querySelectorAll('.speed-btn');
    
    // Get saved values from Chrome Storage
    const data = await chrome.storage.local.get([
        "instagramReelsPlaybackSpeed",
        "instagramBlockNavigation",
        "instagramNavHideCompletely",
        "instagramBlockedNavItems"
    ]);

    const currentSpeed = data.instagramReelsPlaybackSpeed || 1;
    function updateSpeedUI(speed) {
        speedButtons.forEach(btn => {
            if (parseFloat(btn.dataset.speed) === speed) {
                btn.classList.add('active');
            } else {
                btn.classList.remove('active');
            }
        });
    }
    updateSpeedUI(currentSpeed);

    speedButtons.forEach(btn => {
        btn.addEventListener('click', () => {
            const speed = parseFloat(btn.dataset.speed);
            chrome.storage.local.set({ instagramReelsPlaybackSpeed: speed });
            updateSpeedUI(speed);
        });
    });

    // ----------------------------------------------------
    // Navigation Blocker Controls
    // ----------------------------------------------------
    const blockNavToggle = document.getElementById('blockNavToggle');
    const hideCompletelyToggle = document.getElementById('hideCompletelyToggle');
    const navBadge = document.getElementById('navBadge');
    const customTrigger = document.getElementById('customTrigger');
    const customContent = document.getElementById('customContent');
    const chevron = document.getElementById('chevron');
    const navCheckboxes = document.querySelectorAll('.checkbox-group input[data-nav]');
    const selectAllBtn = document.getElementById('selectAllBtn');
    const unselectAllBtn = document.getElementById('unselectAllBtn');

    // Default: navigation blocking is active (true)
    const isNavBlocked = data.instagramBlockNavigation !== undefined ? data.instagramBlockNavigation : true;
    const isHideCompletely = data.instagramNavHideCompletely || false;
    
    const defaultBlockedItems = {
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
    const blockedItems = Object.assign({}, defaultBlockedItems, data.instagramBlockedNavItems || {});

    // Update UI Elements with stored values
    blockNavToggle.checked = isNavBlocked;
    hideCompletelyToggle.checked = isHideCompletely;
    updateBadge(isNavBlocked);

    navCheckboxes.forEach(cb => {
        const key = cb.dataset.nav;
        cb.checked = blockedItems[key] !== false;
    });

    function updateBadge(blocked) {
        if (blocked) {
            navBadge.textContent = 'BLOCKED';
            navBadge.className = 'badge active';
        } else {
            navBadge.textContent = 'OFF';
            navBadge.className = 'badge inactive';
        }
    }

    // Toggle Navigation Blocker Master Switch
    blockNavToggle.addEventListener('change', () => {
        const enabled = blockNavToggle.checked;
        chrome.storage.local.set({ instagramBlockNavigation: enabled });
        updateBadge(enabled);
    });

    // Toggle Hide Completely
    hideCompletelyToggle.addEventListener('change', () => {
        const hide = hideCompletelyToggle.checked;
        chrome.storage.local.set({ instagramNavHideCompletely: hide });
    });

    // Collapsible Trigger
    customTrigger.addEventListener('click', () => {
        customContent.classList.toggle('open');
        chevron.classList.toggle('open');
    });

    // Individual Item Checkboxes
    navCheckboxes.forEach(cb => {
        cb.addEventListener('change', () => {
            const key = cb.dataset.nav;
            blockedItems[key] = cb.checked;
            chrome.storage.local.set({ instagramBlockedNavItems: blockedItems });
        });
    });

    // Select All / Clear All
    selectAllBtn.addEventListener('click', () => {
        navCheckboxes.forEach(cb => {
            cb.checked = true;
            blockedItems[cb.dataset.nav] = true;
        });
        chrome.storage.local.set({ instagramBlockedNavItems: blockedItems });
    });

    unselectAllBtn.addEventListener('click', () => {
        navCheckboxes.forEach(cb => {
            cb.checked = false;
            blockedItems[cb.dataset.nav] = false;
        });
        chrome.storage.local.set({ instagramBlockedNavItems: blockedItems });
    });
});
