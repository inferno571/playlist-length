document.addEventListener('DOMContentLoaded', () => {
    // Load saved API key if available
    chrome.storage.local.get(['ytApiKey'], function (result) {
        if (result.ytApiKey) {
            document.getElementById('apiKey').value = result.ytApiKey;
        }
    });

    document.getElementById('analyzeBtn').addEventListener('click', startAnalysis);

    // Auto-detect URL from current tab
    chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
        if (tabs && tabs[0] && tabs[0].url) {
            const url = tabs[0].url;
            if (url.includes('youtube.com') || url.includes('youtu.be')) {
                const { id, type } = getId(url);
                if (id) {
                    document.getElementById('searchString').value = url;
                }
            }
        }
    });
});

async function startAnalysis() {
    const apiKey = document.getElementById('apiKey').value.trim();
    const searchString = document.getElementById('searchString').value.trim();
    const rangeStart = parseInt(document.getElementById('rangeStart').value) || 1;
    const rangeEnd = parseInt(document.getElementById('rangeEnd').value) || 500;
    const customSpeed = parseFloat(document.getElementById('customSpeed').value) || null;

    const resultsDiv = document.getElementById('results');
    const errorDiv = document.getElementById('error');
    const loadingDiv = document.getElementById('loading');

    resultsDiv.innerHTML = '';
    errorDiv.classList.add('hidden');
    errorDiv.innerText = '';

    if (!apiKey) {
        errorDiv.innerText = "Please enter a YouTube API Key.";
        errorDiv.classList.remove('hidden');
        return;
    }

    // Save API Key for future use
    chrome.storage.local.set({ ytApiKey: apiKey });

    if (!searchString) {
        errorDiv.innerText = "Please enter at least one playlist or video link.";
        errorDiv.classList.remove('hidden');
        return;
    }

    loadingDiv.classList.remove('hidden');

    try {
        const lines = searchString.split('\n');
        const uniquePlaylists = new Set();
        const uniqueVideos = new Set();

        // 1. Parse Input using Regex
        lines.forEach(line => {
            const { id, type } = getId(line);
            if (type === 'playlist') uniquePlaylists.add(id);
            if (type === 'video') uniqueVideos.add(id);
        });

        // 2. Process Playlists
        for (let pid of uniquePlaylists) {
            const result = await processPlaylist(pid, apiKey, rangeStart, rangeEnd, customSpeed);
            renderResult(resultsDiv, result);
        }

        // 3. Process Videos
        if (uniqueVideos.size > 0) {
            const vidArray = Array.from(uniqueVideos);
            const videos = await fetchVideoDetails(vidArray, apiKey);
            videos.forEach(v => {
                const result = processSingleVideo(v, customSpeed);
                renderResult(resultsDiv, result);
            });
        }

        if (uniquePlaylists.size === 0 && uniqueVideos.size === 0) {
            throw new Error("No valid YouTube links found.");
        }

    } catch (err) {
        console.error(err);
        errorDiv.innerText = "Error: " + err.message;
        errorDiv.classList.remove('hidden');
    } finally {
        loadingDiv.classList.add('hidden');
    }
}

// --- Logic from itemlist.py ---

function getId(url) {
    url = url.trim();
    // Regex patterns from itemlist.py
    const patterns = [
        { regex: /^([\S]+list=)([\w_-]+)[\S]*$/, type: 'playlist' },
        { regex: /^([\S]+v=)([\w_-]+)[\S]*$/, type: 'video' },
        { regex: /^([\S]+be\/)([\w_-]+)[\S]*$/, type: 'video' }
    ];

    for (let p of patterns) {
        const match = url.match(p.regex);
        if (match && match[2]) {
            return { id: match[2], type: p.type };
        }
    }
    return { id: null, type: null };
}

// --- Logic from playlist.py & utils.py ---

async function processPlaylist(playlistId, apiKey, rangeStart, rangeEnd, customSpeed) {
    // 1. Fetch Playlist Details (Title)
    const plDetailsUrl = `https://www.googleapis.com/youtube/v3/playlists?part=snippet&id=${playlistId}&key=${apiKey}`;
    const plResponse = await fetch(plDetailsUrl);
    const plData = await plResponse.json();

    if (!plData.items || plData.items.length === 0) {
        throw new Error(`Playlist not found: ${playlistId}`);
    }

    const playlistTitle = plData.items[0].snippet.title;
    const channelTitle = plData.items[0].snippet.channelTitle;

    // 2. Fetch Video IDs (Pagination)
    let videoIds = [];
    let nextPageToken = '';

    do {
        const plItemsUrl = `https://www.googleapis.com/youtube/v3/playlistItems?part=contentDetails&maxResults=50&playlistId=${playlistId}&key=${apiKey}&pageToken=${nextPageToken}`;
        const itemsResp = await fetch(plItemsUrl);
        const itemsData = await itemsResp.json();

        if (itemsData.error) throw new Error(itemsData.error.message);

        itemsData.items.forEach(item => {
            videoIds.push(item.contentDetails.videoId);
        });

        nextPageToken = itemsData.nextPageToken;
    } while (nextPageToken && videoIds.length < 500); // Hard limit 500 from original code

    // 3. Slice range
    const realStart = Math.max(0, rangeStart - 1);
    const realEnd = Math.min(videoIds.length, rangeEnd);
    const idsToFetch = videoIds.slice(realStart, realEnd);

    // 4. Fetch Video Details (Duration)
    const videos = await fetchVideoDetails(idsToFetch, apiKey);

    // 5. Calculate Stats
    let totalSeconds = 0;
    let availableCount = 0;

    videos.forEach(v => {
        const dur = parseDuration(v.contentDetails.duration);
        if (dur > 0) {
            totalSeconds += dur;
            availableCount++;
        }
    });

    const unavailableCount = idsToFetch.length - availableCount;
    const avgSeconds = availableCount > 0 ? totalSeconds / availableCount : 0;

    // Format Output
    return {
        title: `Playlist: ${playlistTitle}`,
        lines: [
            `ID: ${playlistId}`,
            `Creator: ${channelTitle}`,
            `Video Count: ${availableCount} (from ${rangeStart} to ${realEnd}) (${unavailableCount} unavailable)`,
            `Total Length: ${formatDuration(totalSeconds)}`,
            `Avg Length: ${formatDuration(avgSeconds)}`,
            `At 1.25x: ${formatDuration(totalSeconds / 1.25)}`,
            `At 1.50x: ${formatDuration(totalSeconds / 1.50)}`,
            `At 1.75x: ${formatDuration(totalSeconds / 1.75)}`,
            `At 2.00x: ${formatDuration(totalSeconds / 2.00)}`,
            customSpeed ? `At ${customSpeed}x: ${formatDuration(totalSeconds / customSpeed)}` : null
        ]
    };
}

async function fetchVideoDetails(videoIds, apiKey) {
    let allVideos = [];
    // Chunk into 50s
    for (let i = 0; i < videoIds.length; i += 50) {
        const chunk = videoIds.slice(i, i + 50);
        const url = `https://www.googleapis.com/youtube/v3/videos?part=contentDetails,snippet&id=${chunk.join(',')}&key=${apiKey}`;
        const resp = await fetch(url);
        const data = await resp.json();
        if (data.items) {
            allVideos = allVideos.concat(data.items);
        }
    }
    return allVideos;
}

function processSingleVideo(videoData, customSpeed) {
    const dur = parseDuration(videoData.contentDetails.duration);
    const title = videoData.snippet.title;

    return {
        title: `Video: ${title}`,
        lines: [
            `ID: ${videoData.id}`,
            `Duration: ${formatDuration(dur)}`,
            `At 1.25x: ${formatDuration(dur / 1.25)}`,
            `At 1.50x: ${formatDuration(dur / 1.50)}`,
            `At 1.75x: ${formatDuration(dur / 1.75)}`,
            `At 2.00x: ${formatDuration(dur / 2.00)}`,
            customSpeed ? `At ${customSpeed}x: ${formatDuration(dur / customSpeed)}` : null
        ]
    };
}

// --- Helpers ---

// Port of isodate.parse_duration from Python to JS
function parseDuration(duration) {
    const match = duration.match(/PT(\d+H)?(\d+M)?(\d+S)?/);
    if (!match) return 0;

    const hours = (parseInt(match[1]) || 0);
    const minutes = (parseInt(match[2]) || 0);
    const seconds = (parseInt(match[3]) || 0);

    return (hours * 3600) + (minutes * 60) + seconds;
}

// Port of parse() from utils.py
function formatDuration(totalSeconds) {
    totalSeconds = Math.floor(totalSeconds);
    const days = Math.floor(totalSeconds / 86400);
    totalSeconds %= 86400;
    const hours = Math.floor(totalSeconds / 3600);
    totalSeconds %= 3600;
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;

    let parts = [];
    if (days > 0) parts.push(`${days} day${days !== 1 ? 's' : ''}`);
    if (hours > 0) parts.push(`${hours} hour${hours !== 1 ? 's' : ''}`);
    if (minutes > 0) parts.push(`${minutes} minute${minutes !== 1 ? 's' : ''}`);
    if (seconds > 0) parts.push(`${seconds} second${seconds !== 1 ? 's' : ''}`);

    return parts.length > 0 ? parts.join(', ') : "0 seconds";
}

function renderResult(container, data) {
    const card = document.createElement('div');
    card.className = 'card';

    const title = document.createElement('div');
    title.className = 'card-title';
    title.innerText = data.title;
    card.appendChild(title);

    data.lines.forEach(line => {
        if (line) {
            const p = document.createElement('p');
            p.className = 'card-detail';
            p.innerText = line;
            card.appendChild(p);
        }
    });

    container.appendChild(card);
}
