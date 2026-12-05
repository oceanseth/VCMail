import { initializeApp } from "https://www.gstatic.com/firebasejs/9.23.0/firebase-app.js";
import { getAuth, onAuthStateChanged, signInWithPopup, GoogleAuthProvider, signOut, createUserWithEmailAndPassword, signInWithEmailAndPassword, EmailAuthProvider } from "https://www.gstatic.com/firebasejs/9.23.0/firebase-auth.js";
import { getDatabase, ref, get, set, push, query, orderByChild, limitToLast, startAfter, startAt, endAt, onValue, onChildAdded } from "https://www.gstatic.com/firebasejs/9.23.0/firebase-database.js";
import { firebaseConfig, vcmailConfig } from "./firebaseConfig.js";
import { initDomainAdmin, fetchAdminState, showPendingNotice, refreshUsersPanel } from './domainAdmin.js';
import {
  getGoogleOAuthClientId,
  isGoogleCalendarConfigured,
  hasCalendarAccessToken,
  hasStoredCalendarToken,
  getLocallyValidAccessToken,
  connectGoogleCalendar,
  disconnectGoogleCalendar,
  getValidAccessToken,
  isIcsAttachment,
  fetchIcsText,
  checkIcsExistsOnCalendar,
  importIcsToCalendar,
  parseFirstVeventIcs,
  formatIcsEventPreview,
  listWritableCalendars,
  getTargetCalendarId,
  setTargetCalendarId,
} from "./googleCalendar.js";

// Get VCMail configuration from window object or use defaults
const config = window.VCMAIL_CONFIG || vcmailConfig || {
  domain: "example.com",
  webmailDomain: "mail.example.com",
  apiEndpoint: "https://api.example.com",
  storageCacheKey: "vcmail_email_cache",
  googleOAuthClientId: "",
  buildId: "unknown"
};

function decodeMimeHeaderBytes(bytes, charset) {
  const charsetLower = (charset || 'utf-8').toLowerCase().replace(/_/g, '-');
  const label = (charsetLower === 'utf8' || charsetLower === 'us-ascii' || charsetLower === 'ascii')
    ? 'utf-8'
    : charsetLower;

  try {
    return new TextDecoder(label).decode(bytes);
  } catch (error) {
    if (label === 'iso-8859-1' || label === 'iso8859-1' || label === 'latin1' || label === 'latin-1') {
      return Array.from(bytes, byte => String.fromCharCode(byte)).join('');
    }

    try {
      return new TextDecoder('utf-8').decode(bytes);
    } catch (fallbackError) {
      return Array.from(bytes, byte => String.fromCharCode(byte)).join('');
    }
  }
}

function decodeRfc2047EncodedWord(match, charset, encoding, encodedText) {
  try {
    let bytes;

    if (encoding.toUpperCase() === 'B') {
      const binary = atob(encodedText.replace(/\s/g, ''));
      bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
    } else if (encoding.toUpperCase() === 'Q') {
      const cleanedText = encodedText.replace(/=\r?\n/g, '').replace(/_/g, ' ');
      const decodedBytes = [];
      let i = 0;

      while (i < cleanedText.length) {
        if (cleanedText[i] === '=' && i + 2 < cleanedText.length) {
          const hex = cleanedText.substring(i + 1, i + 3);
          if (/^[A-Fa-f0-9]{2}$/.test(hex)) {
            decodedBytes.push(parseInt(hex, 16));
            i += 3;
            continue;
          }
        }

        decodedBytes.push(cleanedText.charCodeAt(i) & 0xFF);
        i++;
      }

      bytes = Uint8Array.from(decodedBytes);
    } else {
      return match;
    }

    return decodeMimeHeaderBytes(bytes, charset);
  } catch (error) {
    console.warn('Failed to decode RFC 2047 header:', match, error);
    return match;
  }
}

function decodeRfc2047Header(value) {
  if (typeof value !== 'string' || !value) return value;

  // RFC 2047 §6.2: linear whitespace between two adjacent encoded words is
  // deleted — senders split long subjects mid-word across encoded words when
  // folding the header, so keeping the separator space corrupts the text.
  return value
    .replace(/(\?=)[ \t\r\n]+(=\?)/g, '$1$2')
    .replace(/=\?([^?]+)\?([BQ])\?([^?]*)\?=/gi, (match, charset, encoding, encodedText) => (
      decodeRfc2047EncodedWord(match, charset, encoding, encodedText)
    ))
    .replace(/(^|[\s(<,;])\?([^?\s]+)\?([BQ])\?([^?]*)\?=/gi, (match, prefix, charset, encoding, encodedText) => (
      prefix + decodeRfc2047EncodedWord(match.substring(prefix.length), charset, encoding, encodedText)
    ));
}

function normalizeEmailAddressHeaders(email) {
  if (!email) return email;

  if (typeof email.from === 'string') {
    email.from = decodeRfc2047Header(email.from);
  }
  if (typeof email.to === 'string') {
    email.to = decodeRfc2047Header(email.to);
  }

  return email;
}

// Log build ID and Firebase config for debugging
console.log('📦 VCMail Build ID:', config.buildId || 'missing');
console.log('🔧 Firebase Config:', {
  projectId: firebaseConfig.projectId,
  authDomain: firebaseConfig.authDomain,
  apiKey: firebaseConfig.apiKey ? firebaseConfig.apiKey.substring(0, 10) + '...' : 'MISSING',
  databaseURL: firebaseConfig.databaseURL
});

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getDatabase(app);

// State management
let currentUser = null;
let userEmail = null;
let userUid = null;
let username = null;
let viewingEmail = null;
let composing = false;
let replyingTo = null;
let emailListener = null; // For real-time updates
let lastEmailTimestamp = 0; // Track latest email timestamp
let isSignUpMode = false; // Track if we're in sign-up mode
let currentFolder = 'inbox'; // Track current folder (inbox or sent)
let totalInboxCount = 0; // Track total inbox count
let totalSentCount = 0; // Track total sent count
let composeQuoteState = null; // Original message quote for the open compose/reply
let replyAllMode = false; // The open reply goes to everyone on the original

// Email cache management
const EMAIL_CACHE_VERSION = 2;
class EmailCache {
  constructor(maxSize = 1000) {
    this.maxSize = maxSize;
    this.storageKey = config.storageCacheKey || 'vcmail_email_cache';
    
    // Initialize from localStorage or create new
    this.loadFromStorage();
  }

  // Load cache from localStorage
  loadFromStorage() {
    try {
      const stored = localStorage.getItem(this.storageKey);
      if (stored) {
        const data = JSON.parse(stored);
        this.inboxCache = new Map((data.inboxCache || []).map(([id, email]) => [id, normalizeEmailAddressHeaders(email)]));
        this.sentCache = new Map((data.sentCache || []).map(([id, email]) => [id, normalizeEmailAddressHeaders(email)]));
        this.inboxOrder = data.inboxOrder || [];
        this.sentOrder = data.sentOrder || [];
        this.lastInboxQuery = data.lastInboxQuery || null;
        this.lastSentQuery = data.lastSentQuery || null;
        this.inboxLastTimestamp = data.inboxLastTimestamp || null;
        this.sentLastTimestamp = data.sentLastTimestamp || null;
        this.inboxHasMore = data.inboxHasMore !== undefined ? data.inboxHasMore : true;
        this.sentHasMore = data.sentHasMore !== undefined ? data.sentHasMore : true;
        this.inboxListedTo = data.inboxListedTo || 0;
        this.sentListedTo = data.sentListedTo || 0;
        // A cache written before lists were paged by date can have gaps and a
        // wrong idea of whether older mail exists: start clean.
        if (data.cacheVersion !== EMAIL_CACHE_VERSION) {
          this.initializeEmptyCache();
          return;
        }
        this._sortOrder('inbox');
        this._sortOrder('sent');

        console.log(`📧 Loaded cache from localStorage: ${this.inboxCache.size} inbox, ${this.sentCache.size} sent emails`);
      } else {
        this.initializeEmptyCache();
      }
    } catch (error) {
      console.error('Error loading cache from localStorage:', error);
      this.initializeEmptyCache();
    }
  }

  // Initialize empty cache
  initializeEmptyCache() {
    this.inboxCache = new Map();
    this.sentCache = new Map();
    this.inboxOrder = [];
    this.sentOrder = [];
    this.lastInboxQuery = null;
    this.lastSentQuery = null;
    this.inboxLastTimestamp = null;
    this.sentLastTimestamp = null;
    this.inboxHasMore = true;
    this.sentHasMore = true;
    this.inboxListedTo = 0;
    this.sentListedTo = 0;
  }

  // Newest first. Mail reaches the cache in whatever order it was fetched
  // (a page of older mail, a refresh, one new arrival), so the list order
  // always comes from the timestamps and never from the order of arrival.
  _sortOrder(folder) {
    const cache = folder === 'inbox' ? this.inboxCache : this.sentCache;
    const order = folder === 'inbox' ? this.inboxOrder : this.sentOrder;
    const time = (id) => Number(cache.get(id)?.timestamp) || 0;
    order.sort((a, b) => (time(b) - time(a)) || (a < b ? 1 : a > b ? -1 : 0));
  }

  // Timestamps of the newest and the oldest mail held for a folder (0 when empty).
  getTimestampBounds(folder) {
    const cache = folder === 'inbox' ? this.inboxCache : this.sentCache;
    let newest = 0;
    let oldest = 0;
    for (const email of cache.values()) {
      const time = Number(email.timestamp) || 0;
      if (!time) continue;
      if (time > newest) newest = time;
      if (!oldest || time < oldest) oldest = time;
    }
    return { newest, oldest };
  }

  // Forget one folder's mail (the next load starts from the newest again).
  resetFolder(folder) {
    if (folder === 'inbox') {
      this.inboxCache.clear();
      this.inboxOrder = [];
      this.inboxListedTo = 0;
    } else {
      this.sentCache.clear();
      this.sentOrder = [];
      this.sentListedTo = 0;
    }
    this.saveToStorage();
  }

  // Save cache to localStorage
  saveToStorage() {
    try {
      const data = {
        cacheVersion: EMAIL_CACHE_VERSION,
        inboxListedTo: this.inboxListedTo,
        sentListedTo: this.sentListedTo,
        inboxCache: Array.from(this.inboxCache.entries()),
        sentCache: Array.from(this.sentCache.entries()),
        inboxOrder: this.inboxOrder,
        sentOrder: this.sentOrder,
        lastInboxQuery: this.lastInboxQuery,
        lastSentQuery: this.lastSentQuery,
        inboxLastTimestamp: this.inboxLastTimestamp,
        sentLastTimestamp: this.sentLastTimestamp,
        inboxHasMore: this.inboxHasMore,
        sentHasMore: this.sentHasMore
      };
      localStorage.setItem(this.storageKey, JSON.stringify(data));
    } catch (error) {
      console.error('Error saving cache to localStorage:', error);
    }
  }

  // Create lightweight email metadata (no content/attachments)
  createLightweightEmail(email) {
    if (!email) return email;
    const normalizedEmail = normalizeEmailAddressHeaders({ ...email });
    return {
      id: normalizedEmail.id,
      subject: normalizedEmail.subject,
      from: normalizedEmail.from,
      to: normalizedEmail.to,
      ...(normalizedEmail.cc !== undefined ? { cc: normalizedEmail.cc } : {}),
      timestamp: normalizedEmail.timestamp,
      read: normalizedEmail.read,
      hasAttachments: normalizedEmail.hasAttachments,
      attachmentCount: normalizedEmail.structure?.attachments?.length || normalizedEmail.attachmentCount || 0,
      messageId: normalizedEmail.messageId,
      contentType: normalizedEmail.contentType,
      contentS3Key: normalizedEmail.contentS3Key, // Keep S3 key reference
      headers: normalizedEmail.headers || null,
      structure: normalizedEmail.structure ? {
        type: normalizedEmail.structure.type,
        boundary: normalizedEmail.structure.boundary,
        preferredContent: normalizedEmail.structure.preferredContent ? {
          type: normalizedEmail.structure.preferredContent.type,
          partKey: normalizedEmail.structure.preferredContent.partKey
        } : null,
        attachments: normalizedEmail.structure.attachments ? normalizedEmail.structure.attachments.map(att => ({
          partKey: att.partKey,
          filename: att.filename,
          contentType: att.contentType,
          size: att.size,
          s3Key: att.s3Key,
          isInline: att.isInline
        })) : []
      } : null
    };
  }

  // Add emails to cache
  addEmails(folder, emails, isLoadMore = false) {
    const cache = folder === 'inbox' ? this.inboxCache : this.sentCache;
    const order = folder === 'inbox' ? this.inboxOrder : this.sentOrder;
    
    console.log(`📧 Adding ${emails.length} emails to ${folder} cache (isLoadMore: ${isLoadMore})`);
    console.log(`📧 Current ${folder} cache size: ${cache.size}, order length: ${order.length}`);
    
    let newEmails = 0;
    emails.forEach(email => {
      if (!cache.has(email.id)) {
        // For sent emails, always mark as read
        if (folder === 'sent') {
          email.read = true;
        }
        
        // Store lightweight metadata only (no content/attachments)
        const lightweightEmail = this.createLightweightEmail(email);
        cache.set(email.id, lightweightEmail);
        order.push(email.id);
        newEmails++;
      } else {
        console.log(`📧 Email ${email.id} already in ${folder} cache, skipping`);
      }
    });

    this._sortOrder(folder);

    // Maintain cache size (remove oldest if needed)
    this._maintainSize(folder);

    // Save to localStorage
    this.saveToStorage();

    console.log(`📧 After adding: ${folder} cache size: ${cache.size}, order length: ${order.length}, new emails: ${newEmails}`);
    
    return newEmails;
  }

  // Get emails for display (with pagination)
  getEmails(folder, page = 1, pageSize = 20) {
    const cache = folder === 'inbox' ? this.inboxCache : this.sentCache;
    const order = folder === 'inbox' ? this.inboxOrder : this.sentOrder;
    
    const startIndex = (page - 1) * pageSize;
    const endIndex = startIndex + pageSize;
    const emailIds = order.slice(startIndex, endIndex);
    
    return emailIds.map(id => cache.get(id)).filter(Boolean);
  }

  // Get all cached emails (for display)
  getAllCachedEmails(folder) {
    const cache = folder === 'inbox' ? this.inboxCache : this.sentCache;
    const order = folder === 'inbox' ? this.inboxOrder : this.sentOrder;
    
    const emails = order.map(id => cache.get(id)).filter(Boolean);
    console.log(`📧 getAllCachedEmails(${folder}): cache size=${cache.size}, order length=${order.length}, returned emails=${emails.length}`);
    
    return emails;
  }

  // Get all cached emails (for search)
  getAllEmails(folder) {
    const cache = folder === 'inbox' ? this.inboxCache : this.sentCache;
    return Array.from(cache.values());
  }

  // Add single email (for real-time updates)
  addEmail(folder, email) {
    const cache = folder === 'inbox' ? this.inboxCache : this.sentCache;
    const order = folder === 'inbox' ? this.inboxOrder : this.sentOrder;
    
    if (!cache.has(email.id)) {
      // For sent emails, always mark as read
      if (folder === 'sent') {
        email.read = true;
      }
      
      // Store lightweight metadata only (no content/attachments)
      const lightweightEmail = this.createLightweightEmail(email);
      cache.set(email.id, lightweightEmail);
      order.push(email.id);
      this._sortOrder(folder);
      this._maintainSize(folder);
      this.saveToStorage();
      return true;
    }
    return false;
  }

  // Update email with full content (for in-memory use, doesn't persist to localStorage)
  updateEmailWithContent(folder, emailId, fullEmail) {
    const cache = folder === 'inbox' ? this.inboxCache : this.sentCache;
    if (cache.has(emailId)) {
      // Merge full content with existing metadata
      const existing = cache.get(emailId);
      const loadedAttachments = fullEmail.attachments || fullEmail.structure?.attachments || [];
      cache.set(emailId, {
        ...existing,
        content: fullEmail.content,
        structure: fullEmail.structure, // Include full structure with attachment content
        attachments: fullEmail.attachments || existing.attachments,
        hasAttachments: loadedAttachments.length > 0 ? true : existing.hasAttachments,
        attachmentCount: loadedAttachments.length > 0 ? loadedAttachments.length : existing.attachmentCount,
        _attachmentsChecked: true,
        headers: fullEmail.headers || existing.headers
      });
      // Don't save to localStorage - this is temporary in-memory data
    }
  }

  // Remove email (for deletions)
  removeEmail(folder, emailId) {
    const cache = folder === 'inbox' ? this.inboxCache : this.sentCache;
    const order = folder === 'inbox' ? this.inboxOrder : this.sentOrder;
    
    cache.delete(emailId);
    const index = order.indexOf(emailId);
    if (index > -1) {
      order.splice(index, 1);
    }
    
    // Save to localStorage
    this.saveToStorage();
  }

  // Check if we have recent data
  isDataFresh(folder, maxAge = 5 * 60 * 1000) { // 5 minutes
    const lastQuery = folder === 'inbox' ? this.lastInboxQuery : this.lastSentQuery;
    return lastQuery && (Date.now() - lastQuery) < maxAge;
  }

  // How far the folder's list has been fetched: the newest timestamp a list
  // query has returned (0 when it was never listed). Mail that reaches the
  // cache another way (a message just sent, a live arrival) does not move it,
  // so a refresh still picks up whatever else was written in between.
  getListedTo(folder) {
    return (folder === 'inbox' ? this.inboxListedTo : this.sentListedTo) || 0;
  }

  setListedTo(folder, timestamp) {
    const value = Math.max(this.getListedTo(folder), Number(timestamp) || 0);
    if (folder === 'inbox') this.inboxListedTo = value;
    else this.sentListedTo = value;
    this.saveToStorage();
  }

  isFull(folder) {
    return (folder === 'inbox' ? this.inboxCache : this.sentCache).size >= this.maxSize;
  }

  // Check if there are more emails to load
  hasMore(folder) {
    return folder === 'inbox' ? this.inboxHasMore : this.sentHasMore;
  }

  // Set has more flag
  setHasMore(folder, hasMore) {
    if (folder === 'inbox') {
      this.inboxHasMore = hasMore;
    } else {
      this.sentHasMore = hasMore;
    }
    
    // Save to localStorage
    this.saveToStorage();
  }

  // Get last timestamp for pagination
  getLastTimestamp(folder) {
    return folder === 'inbox' ? this.inboxLastTimestamp : this.sentLastTimestamp;
  }

  // Set last timestamp for pagination
  setLastTimestamp(folder, timestamp) {
    if (folder === 'inbox') {
      this.inboxLastTimestamp = timestamp;
    } else {
      this.sentLastTimestamp = timestamp;
    }
    
    // Save to localStorage
    this.saveToStorage();
  }

  // Mark data as fresh
  markDataFresh(folder) {
    if (folder === 'inbox') {
      this.lastInboxQuery = Date.now();
    } else {
      this.lastSentQuery = Date.now();
    }
    
    // Save to localStorage
    this.saveToStorage();
  }

  // Clear cache
  clear() {
    this.inboxCache.clear();
    this.sentCache.clear();
    this.inboxOrder = [];
    this.sentOrder = [];
    this.lastInboxQuery = null;
    this.lastSentQuery = null;
    this.inboxLastTimestamp = null;
    this.sentLastTimestamp = null;
    this.inboxHasMore = true;
    this.sentHasMore = true;
    
    this.inboxListedTo = 0;
    this.sentListedTo = 0;
    // Clear localStorage
    localStorage.removeItem(this.storageKey);
  }

  // Get cache stats
  getStats() {
    return {
      inbox: {
        count: this.inboxCache.size,
        lastQuery: this.lastInboxQuery
      },
      sent: {
        count: this.sentCache.size,
        lastQuery: this.lastSentQuery
      }
    };
  }

  // Maintain cache size
  _maintainSize(folder) {
    const cache = folder === 'inbox' ? this.inboxCache : this.sentCache;
    const order = folder === 'inbox' ? this.inboxOrder : this.sentOrder;
    
    while (cache.size > this.maxSize) {
      const oldestId = order.pop(); // Remove oldest
      if (oldestId) {
        cache.delete(oldestId);
      }
    }
  }

  // Clear old cache data (older than 30 days)
  clearOldCache() {
    const thirtyDaysAgo = Date.now() - (30 * 24 * 60 * 60 * 1000);
    let clearedInbox = 0;
    let clearedSent = 0;
    
    // Clear old inbox emails
    for (const [id, email] of this.inboxCache) {
      if (email.timestamp < thirtyDaysAgo) {
        this.inboxCache.delete(id);
        const index = this.inboxOrder.indexOf(id);
        if (index > -1) {
          this.inboxOrder.splice(index, 1);
        }
        clearedInbox++;
      }
    }
    
    // Clear old sent emails
    for (const [id, email] of this.sentCache) {
      if (email.timestamp < thirtyDaysAgo) {
        this.sentCache.delete(id);
        const index = this.sentOrder.indexOf(id);
        if (index > -1) {
          this.sentOrder.splice(index, 1);
        }
        clearedSent++;
      }
    }
    
    if (clearedInbox > 0 || clearedSent > 0) {
      console.log(`📧 Cleared old cache: ${clearedInbox} inbox, ${clearedSent} sent emails`);
      this.saveToStorage();
    }
  }
}

// Initialize email cache
const emailCache = new EmailCache(1000); // Cache up to 1000 emails per folder

// Clear old cache data periodically
setInterval(() => {
  emailCache.clearOldCache();
}, 24 * 60 * 60 * 1000); // Once per day

// Debug function to log cache stats
function logCacheStats() {
  const stats = emailCache.getStats();
  const storageSize = localStorage.getItem(config.storageCacheKey || 'vcmail_email_cache')?.length || 0;
  console.log('📊 Cache Stats:', {
    inbox: {
      count: stats.inbox.count,
      lastQuery: stats.inbox.lastQuery ? new Date(stats.inbox.lastQuery).toLocaleTimeString() : 'Never'
    },
    sent: {
      count: stats.sent.count,
      lastQuery: stats.sent.lastQuery ? new Date(stats.sent.lastQuery).toLocaleTimeString() : 'Never'
    },
    realtime: {
      lastEmailTimestamp: lastEmailTimestamp,
      totalInboxCount: totalInboxCount,
      totalSentCount: totalSentCount
    },
    storage: {
      size: `${(storageSize / 1024).toFixed(1)}KB`
    }
  });
}

// Debug function to check Firebase sent folder
async function debugSentFolder() {
  if (!userUid) {
    console.log('❌ No user UID available');
    return;
  }
  
  try {
    console.log('🔍 Debugging sent folder...');
    console.log('👤 User UID:', userUid);
    console.log('👤 Username:', username);
    
    // Check Firebase sent folder
    const sentRef = ref(db, `sent/${userUid}`);
    const sentSnap = await get(sentRef);
    
    if (sentSnap.exists()) {
      console.log('📁 Sent folder exists in Firebase');
      const sentEmails = [];
      sentSnap.forEach(child => {
        sentEmails.push({ id: child.key, ...child.val() });
      });
      console.log('📧 Sent emails in Firebase:', sentEmails);
      console.log('📊 Total sent emails in Firebase:', sentEmails.length);
    } else {
      console.log('❌ Sent folder does not exist in Firebase');
    }
    
    // Check email counts
    const countsRef = ref(db, `users/${userUid}/emailCounts`);
    const countsSnap = await get(countsRef);
    if (countsSnap.exists()) {
      console.log('📊 Email counts in Firebase:', countsSnap.val());
    } else {
      console.log('❌ Email counts not found in Firebase');
    }
    
    // Check cache
    console.log('📊 Cache sent emails:', emailCache.getAllEmails('sent'));
    
  } catch (error) {
    console.error('❌ Error debugging sent folder:', error);
  }
}

// Log cache stats every 30 seconds for debugging
setInterval(logCacheStats, 30000);

// Mobile-friendly date formatting
function formatDateForMobile(timestamp) {
  const date = new Date(timestamp);
  const now = new Date();
  const diffInHours = (now - date) / (1000 * 60 * 60);
  
  // If less than 24 hours, show time
  if (diffInHours < 24) {
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  // If less than 7 days, show day name
  else if (diffInHours < 168) {
    return date.toLocaleDateString([], { weekday: 'short' });
  }
  // Otherwise show date
  else {
    return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
  }
}

function escapeHtml(text) {
  if (text == null) return '';
  const d = document.createElement('div');
  d.textContent = String(text);
  return d.innerHTML;
}

// Format file size for display
function formatFileSize(bytes) {
  if (bytes === 0) return '0 Bytes';
  
  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

// DOM elements
const appContainer = document.getElementById('app');
const signinSection = document.getElementById('signin-section');
const setupSection = document.getElementById('setup-section');
const inboxSection = document.getElementById('inbox-section');
const emailViewSection = document.getElementById('email-view-section');
const composeSection = document.getElementById('compose-section');
const settingsSection = document.getElementById('settings-section');

// Authentication form elements
const authForm = document.getElementById('auth-form');
const signinToggle = document.getElementById('signin-toggle');
const signupToggle = document.getElementById('signup-toggle');
const authEmail = document.getElementById('auth-email');
const authPassword = document.getElementById('auth-password');
const confirmPasswordGroup = document.getElementById('confirm-password-group');
const authConfirmPassword = document.getElementById('auth-confirm-password');
const authError = document.getElementById('auth-error');
const authSubmitBtn = document.getElementById('auth-submit-btn');
const googleSigninBtn = document.getElementById('google-signin-btn');

// Form elements
const setupForm = document.getElementById('setup-form');
const usernameInput = document.getElementById('username-input');
const composeForm = document.getElementById('compose-form');
const toInput = document.getElementById('to-input');
const ccInput = document.getElementById('cc-input');
const ccField = document.getElementById('cc-field');
const showCcBtn = document.getElementById('show-cc-btn');
const subjectInput = document.getElementById('subject-input');
const bodyInput = document.getElementById('body-input');
const bodyEditor = document.getElementById('body-editor');
const composeToolbar = document.getElementById('compose-toolbar');
const quoteToggle = document.getElementById('quote-toggle');
const subjectField = document.getElementById('subject-field');
const editSubjectBtn = document.getElementById('edit-subject-btn');
const originalQuoteEl = document.getElementById('original-quote');

// Display elements
const inboxList = document.getElementById('inbox-list');
const loadMoreBtn = document.getElementById('load-more-btn');
const emailSubject = document.getElementById('email-subject');
const emailFrom = document.getElementById('email-from');
const emailTo = document.getElementById('email-to');
const emailCc = document.getElementById('email-cc');
const emailCcRow = document.getElementById('email-cc-row');
const emailDate = document.getElementById('email-date');
const emailAttachmentsHeader = document.getElementById('email-attachments-header');
if (emailAttachmentsHeader) {
  emailAttachmentsHeader.addEventListener('click', async (e) => {
    const openSettingsBtn = e.target.closest('.gcal-open-settings-btn');
    if (openSettingsBtn) {
      e.preventDefault();
      showSettingsView();
      return;
    }
    const btn = e.target.closest('.gcal-import-btn');
    if (!btn) return;
    e.preventDefault();
    const index = parseInt(btn.getAttribute('data-gcal-att-index'), 10);
    if (!viewingEmail || Number.isNaN(index)) return;
    const attachmentsToShow = viewingEmail.attachments || viewingEmail.structure?.attachments || [];
    const att = attachmentsToShow[index];
    if (!att || !isIcsAttachment(att)) return;
    const clientId = getGoogleOAuthClientId(config);
    btn.disabled = true;
    const prevText = btn.textContent;
    btn.textContent = 'Adding…';
    try {
      let token = await getValidAccessToken(clientId);
      if (!token) {
        // We are inside a user gesture, so a connect popup is acceptable here.
        try {
          const tr = await connectGoogleCalendar(clientId);
          token = tr?.access_token || null;
        } catch (connectErr) {
          console.warn('Google Calendar connect failed', connectErr);
        }
      }
      if (!token) {
        btn.disabled = false;
        btn.textContent = prevText;
        alert('Google Calendar connection was cancelled or failed. You can also connect in Settings.');
        return;
      }
      const icsText = await fetchIcsText(att);
      if (!icsText) {
        btn.disabled = false;
        btn.textContent = prevText;
        alert('Could not read the calendar file.');
        return;
      }
      await importIcsToCalendar(token, icsText);
      const row = btn.closest('.attachment-item-gcal');
      const status = row?.querySelector('.gcal-ics-status');
      if (status) {
        status.textContent = 'Exists on Calendar';
        status.classList.add('gcal-exists');
      }
      btn.remove();
    } catch (err) {
      console.error(err);
      alert(err.message || 'Could not add to calendar');
      btn.disabled = false;
      btn.textContent = prevText || 'Add to Google Calendar';
    }
  });
}

async function hydrateIcsAttachmentsUi(attachmentsToShow) {
  if (!emailAttachmentsHeader) return;
  const clientId = getGoogleOAuthClientId(config);
  const gcalConfigured = isGoogleCalendarConfigured(config);

  for (let index = 0; index < attachmentsToShow.length; index++) {
    const att = attachmentsToShow[index];
    if (!isIcsAttachment(att)) continue;

    const previewRoot = emailAttachmentsHeader.querySelector(`[data-ics-preview-root="${index}"]`);
    let icsText = null;
    try {
      icsText = await fetchIcsText(att);
    } catch (err) {
      console.warn('ICS fetch failed', err);
      if (previewRoot) {
        previewRoot.innerHTML = '<span class="ics-preview-error">Could not load invitation file</span>';
      }
      continue;
    }
    if (!icsText) {
      if (previewRoot) {
        previewRoot.innerHTML = '<span class="ics-preview-error">No invitation data</span>';
      }
      continue;
    }

    const parsed = parseFirstVeventIcs(icsText);
    const preview = formatIcsEventPreview(parsed);
    if (previewRoot) {
      previewRoot.innerHTML = preview
        ? `<span class="ics-event-preview">${escapeHtml(preview)}</span>`
        : '<span class="ics-preview-muted">No event details parsed (download the file to view)</span>';
    }

    if (!gcalConfigured) continue;

    const row = emailAttachmentsHeader.querySelector(`[data-gcal-ics-index="${index}"]`);
    const statusEl = row?.querySelector('.gcal-ics-status');
    if (!statusEl) continue;

    // Never open Google UI during render: use the stored token only if it is
    // still valid. An expired token means the user connected before — show the
    // import button and refresh the token inside the click (user gesture).
    const accessToken = getLocallyValidAccessToken();
    if (!accessToken) {
      statusEl.innerHTML = hasStoredCalendarToken()
        ? `<button type="button" class="btn btn-secondary gcal-import-btn" data-gcal-att-index="${index}">Add to Google Calendar</button>`
        : '<button type="button" class="btn btn-secondary gcal-open-settings-btn">Connect Google Calendar</button>';
      continue;
    }

    try {
      const { exists } = await checkIcsExistsOnCalendar(accessToken, icsText);
      if (exists) {
        statusEl.textContent = 'Already on your calendar';
        statusEl.classList.add('gcal-exists');
      } else {
        statusEl.innerHTML = `<button type="button" class="btn btn-secondary gcal-import-btn" data-gcal-att-index="${index}">Add to Google Calendar</button>`;
      }
    } catch (e) {
      console.warn('Calendar duplicate check failed', e);
      statusEl.innerHTML = `<button type="button" class="btn btn-secondary gcal-import-btn" data-gcal-att-index="${index}">Add to Google Calendar</button>`;
    }
  }
}

async function refreshGcalTargetCalendarSelect() {
  const wrap = document.getElementById('gcal-target-calendar-wrap');
  const sel = document.getElementById('gcal-target-calendar-select');
  if (!wrap || !sel) return;
  if (!isGoogleCalendarConfigured(config) || !hasCalendarAccessToken()) {
    wrap.classList.add('hidden');
    return;
  }
  const clientId = getGoogleOAuthClientId(config);
  const token = await getValidAccessToken(clientId);
  if (!token) {
    wrap.classList.add('hidden');
    return;
  }
  wrap.classList.remove('hidden');
  sel.disabled = true;
  try {
    const calendars = await listWritableCalendars(token);
    const current = getTargetCalendarId();
    sel.innerHTML = '';
    let matched = false;
    for (const c of calendars) {
      const opt = document.createElement('option');
      opt.value = c.id;
      opt.textContent = (c.summary || c.id) + (c.primary ? ' (primary)' : '');
      const selectMe = current === 'primary' ? !!c.primary : c.id === current;
      if (selectMe) {
        opt.selected = true;
        matched = true;
      }
      sel.appendChild(opt);
    }
    if (!matched && current !== 'primary') {
      const opt = document.createElement('option');
      opt.value = current;
      opt.textContent = `${current} (saved)`;
      opt.selected = true;
      sel.insertBefore(opt, sel.firstChild);
    } else if (!matched && sel.options.length > 0) {
      sel.options[0].selected = true;
    }
  } catch (err) {
    console.warn('Could not load calendar list', err);
    wrap.classList.add('hidden');
  } finally {
    sel.disabled = false;
  }
}

function updateCalendarSettingsPanel() {
  const disabled = document.getElementById('calendar-settings-disabled');
  const active = document.getElementById('calendar-settings-active');
  const statusEl = document.getElementById('calendar-connection-status');
  const connectBtn = document.getElementById('calendar-connect-btn');
  const disconnectBtn = document.getElementById('calendar-disconnect-btn');
  const googleHint = document.getElementById('calendar-google-signin-hint');
  if (!disabled || !active) return;
  if (!isGoogleCalendarConfigured(config)) {
    disabled.classList.remove('hidden');
    active.classList.add('hidden');
  } else {
    disabled.classList.add('hidden');
    active.classList.remove('hidden');
    const connected = hasCalendarAccessToken();
    if (statusEl) statusEl.textContent = connected ? 'Connected (this browser)' : 'Not connected';
    if (connectBtn) connectBtn.classList.toggle('hidden', connected);
    if (disconnectBtn) disconnectBtn.classList.toggle('hidden', !connected);
    const isGoogleAuth = !!(
      currentUser &&
      Array.isArray(currentUser.providerData) &&
      currentUser.providerData.some((p) => p.providerId === 'google.com')
    );
    if (googleHint) googleHint.classList.toggle('hidden', !isGoogleAuth);
    void refreshGcalTargetCalendarSelect();
  }
}

const emailContent = document.getElementById('email-content');
const userEmailDisplay = document.getElementById('user-email-display');

// Button elements
const signinBtn = document.getElementById('signin-btn');
const logoutBtn = document.getElementById('logout-btn');
const composeBtn = document.getElementById('compose-btn');
const backToInboxBtn = document.getElementById('back-to-inbox-btn');
const backToInboxComposeBtn = document.getElementById('back-to-inbox-compose-btn');
const replyBtn = document.getElementById('reply-btn');
const replyAllBtn = document.getElementById('reply-all-btn');
const deleteEmailBtn = document.getElementById('delete-email-btn');
const backFromEmailBtn = document.getElementById('back-from-email-btn');
const sendBtn = document.getElementById('send-btn');
const cancelBtn = document.getElementById('cancel-compose-btn');
const settingsBtn = document.getElementById('settings-btn');
const backToInboxSettingsBtn = document.getElementById('back-to-inbox-settings-btn');
const clearCacheBtn = document.getElementById('clear-cache-btn');
const refreshStorageBtn = document.getElementById('refresh-storage-btn');

// Folder and footer elements
const inboxTab = document.getElementById('inbox-tab');
const sentTab = document.getElementById('sent-tab');
const messageCount = document.getElementById('message-count');
const footer = document.getElementById('footer');

// Event listeners
// Authentication form event listeners
signinToggle.addEventListener('click', () => {
  isSignUpMode = false;
  signinToggle.classList.add('active');
  signupToggle.classList.remove('active');
  confirmPasswordGroup.style.display = 'none';
  authSubmitBtn.textContent = 'Sign In';
  authError.textContent = '';
});

signupToggle.addEventListener('click', () => {
  isSignUpMode = true;
  signupToggle.classList.add('active');
  signinToggle.classList.remove('active');
  confirmPasswordGroup.style.display = 'block';
  authSubmitBtn.textContent = 'Sign Up';
  authError.textContent = '';
});

authForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  await handleEmailPasswordAuth();
});

googleSigninBtn.addEventListener('click', () => {
  signInWithPopup(auth, new GoogleAuthProvider());
});

if (logoutBtn) {
  logoutBtn.addEventListener('click', () => signOut(auth));
}

// Email/Password authentication handler
async function handleEmailPasswordAuth() {
  const email = authEmail.value.trim();
  const password = authPassword.value;
  const confirmPassword = authConfirmPassword.value;
  
  // Clear previous errors
  authError.textContent = '';
  
  // Basic validation
  if (!email || !password) {
    authError.textContent = 'Please fill in all required fields.';
    return;
  }
  
  if (isSignUpMode && password !== confirmPassword) {
    authError.textContent = 'Passwords do not match.';
    return;
  }
  
  if (isSignUpMode && password.length < 6) {
    authError.textContent = 'Password must be at least 6 characters long.';
    return;
  }
  
  try {
    // Disable submit button during authentication
    authSubmitBtn.disabled = true;
    authSubmitBtn.textContent = isSignUpMode ? 'Creating Account...' : 'Signing In...';
    
    if (isSignUpMode) {
      // Create new user account
      await createUserWithEmailAndPassword(auth, email, password);
    } else {
      // Sign in existing user
      await signInWithEmailAndPassword(auth, email, password);
    }
    
    // Clear form
    authForm.reset();
    authError.textContent = '';
    
  } catch (error) {
    console.error('Authentication error:', error);
    
    // Show user-friendly error messages
    let errorMessage = 'Authentication failed. Please try again.';
    
    switch (error.code) {
      case 'auth/email-already-in-use':
        errorMessage = 'An account with this email already exists. Please sign in instead.';
        break;
      case 'auth/user-not-found':
        errorMessage = 'No account found with this email. Please sign up instead.';
        break;
      case 'auth/wrong-password':
        errorMessage = 'Incorrect password. Please try again.';
        break;
      case 'auth/weak-password':
        errorMessage = 'Password is too weak. Please choose a stronger password.';
        break;
      case 'auth/invalid-email':
        errorMessage = 'Please enter a valid email address.';
        break;
      case 'auth/too-many-requests':
        errorMessage = 'Too many failed attempts. Please try again later.';
        break;
    }
    
    authError.textContent = errorMessage;
  } finally {
    // Re-enable submit button
    authSubmitBtn.disabled = false;
    authSubmitBtn.textContent = isSignUpMode ? 'Sign Up' : 'Sign In';
  }
}

composeBtn.addEventListener('click', async () => {
  await showComposeView();
});

backToInboxBtn.addEventListener('click', () => {
  if (!confirmDiscardDraft()) return;
  showInboxView();
});

backToInboxComposeBtn.addEventListener('click', () => {
  if (!confirmDiscardDraft()) return;
  showInboxView();
});

async function openReply(all) {
  if (!viewingEmail) return;
  if (all) {
    // Reply all needs the Cc line, which older cached mail does not carry yet.
    const target = viewingEmail;
    await loadCcIfMissing(target, currentFolder);
    if (viewingEmail !== target) return;
    if (target.cc === undefined) showToast('Could not read who was in Cc. Check the recipients before sending.');
  }
  // A reply is already open for this mail: keep the draft, bring it into view,
  // and only change who it goes to when the other button was pressed.
  if (composing && replyingTo && replyingTo.id === viewingEmail.id) {
    if (replyAllMode !== all) applyReplyRecipients(replyingTo, all);
    composeSection.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    bodyEditor?.focus({ preventScroll: true });
    return;
  }
  replyingTo = viewingEmail;
  replyAllMode = all;
  await showComposeView();
}

replyBtn.addEventListener('click', () => openReply(false));
if (replyAllBtn) replyAllBtn.addEventListener('click', () => openReply(true));

deleteEmailBtn.addEventListener('click', async () => {
  if (viewingEmail && confirm('Delete this email?')) {
    await deleteEmail(viewingEmail.id);
    showInboxView();
  }
});

sendBtn.addEventListener('click', async (e) => {
  e.preventDefault();
  await sendEmail();
});

cancelBtn.addEventListener('click', () => {
  if (!confirmDiscardDraft()) return;
  if (replyingTo && viewingEmail) {
    closeReplyComposer();
  } else {
    showInboxView();
  }
});

if (quoteToggle) {
  quoteToggle.addEventListener('click', () => {
    setQuoteExpanded(quoteToggle.getAttribute('aria-expanded') !== 'true');
  });
}

if (showCcBtn) {
  showCcBtn.addEventListener('click', () => {
    if (ccField) ccField.hidden = false;
    showCcBtn.hidden = true;
    ccInput?.focus();
  });
}

if (editSubjectBtn) {
  editSubjectBtn.addEventListener('click', () => {
    if (subjectField) subjectField.hidden = false;
    editSubjectBtn.hidden = true;
    subjectInput.focus();
  });
}

if (composeToolbar) {
  composeToolbar.addEventListener('mousedown', (e) => {
    if (e.target.closest('button')) e.preventDefault();
  });
  composeToolbar.addEventListener('click', onComposeToolbarClick);
}

if (bodyEditor) {
  bodyEditor.addEventListener('input', () => {
    syncBodyInputFromEditor();
    updateEditorEmptyState();
  });
  bodyEditor.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      void sendEmail();
    }
  });
}

settingsBtn.addEventListener('click', () => {
  showSettingsView();
});

// Folder tab event listeners
inboxTab.addEventListener('click', () => {
  switchToFolder('inbox');
});

sentTab.addEventListener('click', () => {
  switchToFolder('sent');
});

setupForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  await setupUsername();
});

// UI state management
function showSigninView() {
  hideAllSections();
  signinSection.classList.remove('hidden');
  appContainer.classList.remove('email-view-mode');
}

function showSetupView() {
  hideAllSections();
  setupSection.classList.remove('hidden');
  appContainer.classList.remove('email-view-mode');
  // Someone whose request is waiting for approval sees that here.
  showPendingNotice(null);
  const askedFor = currentUser;
  fetchAdminState().then((state) => {
    if (askedFor === currentUser && state && state.pending && !username) showPendingNotice(state.pending);
  });
}

function showInboxView() {
  resetComposeQuoteUi();
  hideAllSections();
  inboxSection.classList.remove('hidden');
  appContainer.classList.remove('email-view-mode');
  viewingEmail = null;
  composing = false;
  replyingTo = null;
  renderInboxList();
  
  // Show footer and update message count
  footer.style.display = 'block';
  updateMessageCount();
  
  // Add scroll listener for infinite scroll
  addScrollListener();
}

function extractAndDisplayEmailBody(email) {
  const rawContent = email.content;
  const contentType = email.headers?.content_type;
  
  // Check if content is HTML (either by content-type header or by detecting HTML tags)
  const isHtml = (contentType && contentType.includes('text/html')) ||                 
                 (typeof rawContent === 'string' && /<[a-z][\s\S]*>/i.test(rawContent));
  
  if (isHtml) {
    // Use DOMPurify to sanitize HTML and remove script tags
    // Custom hook to add target="_blank" to all links
    DOMPurify.addHook('uponSanitizeElement', (element, node) => {
      if (element.tagName === 'A' && element.hasAttribute('href')) {
        element.setAttribute('target', '_blank');
        element.setAttribute('rel', 'noopener noreferrer'); // Security best practice
      }
    });

    // Return the sanitized HTML directly - DO NOT convert newlines to <br> tags
    const sanitizedHtml = DOMPurify.sanitize(rawContent, {
      ADD_ATTR: ['target'],
      FORBID_TAGS: ['script', 'object', 'embed', 'applet'],
      FORBID_ATTR: ['onload', 'onerror', 'onclick', 'onmouseover', 'onfocus', 'onblur', 'onchange', 'onsubmit', 'onreset', 'onselect', 'onkeydown', 'onkeypress', 'onkeyup', 'onmousedown', 'onmousemove', 'onmouseout', 'onmouseup', 'onabort', 'onerror', 'onload', 'onresize', 'onscroll', 'onunload'],
      ALLOW_DATA_ATTR: false,
      SANITIZE_DOM: true,
      KEEP_CONTENT: true    
    });
    
    // Remove the hook after use to avoid memory leaks
    DOMPurify.removeHook('uponSanitizeElement');
    
    return sanitizedHtml;
  }
  
  // For plain text content types, format as plain text and sanitize
  return formatPlainTextAsHtml(rawContent);
}

// Replace cid: (Content-ID) image references in HTML with attachment URLs so inline images display.
// Prefer stable inline image URL (apiEndpoint + token) when present so the browser can cache by URL.
function replaceCidReferencesInHtml(html, attachments, apiEndpoint) {
  if (!html || typeof html !== 'string' || !attachments || !attachments.length) return html;
  const cidToUrl = new Map();
  const base = (apiEndpoint || '').replace(/\/$/, '');
  for (const att of attachments) {
    if (!att.contentId) continue;
    const key = att.contentId.trim().toLowerCase();
    // Prefer stable cacheable URL: /api/inlineImage?t=... (same URL per email = browser cache)
    const url = (att.inlineImageToken && base)
      ? `${base}/api/inlineImage?t=${encodeURIComponent(att.inlineImageToken)}`
      : (att.url || (att.content && att.contentType ? `data:${att.contentType};base64,${att.content}` : null));
    if (url && !cidToUrl.has(key)) cidToUrl.set(key, url);
  }
  if (cidToUrl.size === 0) return html;
  return html.replace(/\bsrc\s*=\s*(["']?)cid:([^"'\s>]+)\1/gi, (match, quote, cidValue) => {
    const key = cidValue.trim().toLowerCase();
    const url = cidToUrl.get(key);
    return url ? `src=${quote || '"'}${url}${quote || '"'}` : match;
  });
}

// Helper function to format plain text with proper HTML spacing
// IMPORTANT: This function should ONLY be used for plain text content, not HTML
function formatPlainTextAsHtml(text) {
  if (!text) return '';
  
  // Safety check: if this looks like HTML, don't process it
  // HTML content should be handled by extractAndDisplayEmailBody before reaching here
  if (typeof text === 'string' && /<[a-z][\s\S]*>/i.test(text)) {
    console.warn('formatPlainTextAsHtml received HTML content - this should not happen');
    // Escape HTML and return as plain text to prevent issues
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  
  // Split into paragraphs (double line breaks)
  const paragraphs = text.split(/\r?\n\s*\r?\n/);
  
  // Format each paragraph
  const formattedParagraphs = paragraphs.map(paragraph => {
    const trimmed = paragraph.trim();
    if (!trimmed) return '';
    
    // Convert single line breaks within paragraphs to <br>
    // But be more conservative - only convert if there are actual line breaks
    const lines = trimmed.split(/\r?\n/);
    if (lines.length === 1) {
      // Single line, no need for <br>
      return trimmed;
    } else {
      // Multiple lines, join with <br>
      // Escape any HTML characters in plain text to prevent injection
      return lines.map(line => line.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')).join('<br>');
    }
  }).filter(p => p.length > 0);
  
  // Wrap paragraphs in <p> tags
  return formattedParagraphs.map(p => `<p>${p}</p>`).join('');
}

// Load full email content from S3 (including body and attachments)
async function loadEmailFromS3(emailId, folder = 'inbox') {
  if (!userUid || !emailId) {
    console.error(`❌ loadEmailFromS3: Missing userUid (${userUid}) or emailId (${emailId})`);
    return null;
  }
  
  try {
    console.log(`📧 loadEmailFromS3 called:`, {
      emailId: emailId,
      folder: folder,
      userUid: userUid,
      apiEndpoint: config.apiEndpoint || '(empty)'
    });
    
    // Get Firebase ID token for authentication
    const idToken = await currentUser.getIdToken();
    console.log(`✅ Got Firebase ID token (length: ${idToken.length})`);
    
    // Call loadEmail API to get presigned S3 URLs
    const apiEndpoint = config.apiEndpoint || '';
    const apiPath = `${apiEndpoint}/api/loadEmail?emailId=${encodeURIComponent(emailId)}&folder=${folder === 'inbox' ? 'emails' : 'sent'}`;
    console.log(`📡 Calling API: ${apiPath}`);
    
    const apiResponse = await fetch(apiPath, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${idToken}`
      }
    });
    
    console.log(`📡 API response status: ${apiResponse.status} ${apiResponse.statusText}`);
    
    if (!apiResponse.ok) {
      const errorText = await apiResponse.text();
      console.error(`❌ Failed to load email from API:`, {
        status: apiResponse.status,
        statusText: apiResponse.statusText,
        body: errorText
      });
      throw new Error(`Failed to load email: ${apiResponse.status} - ${errorText}`);
    }
    
    const apiData = await apiResponse.json();
    console.log(`✅ Loaded email metadata from API:`, {
      emailId: apiData.emailId,
      hasContentUrl: !!apiData.contentUrl,
      hasContent: !!apiData.content,
      contentType: apiData.contentType,
      attachmentsCount: apiData.attachments?.length || 0,
      metadata: {
        subject: apiData.metadata?.subject,
        hasAttachments: apiData.metadata?.hasAttachments,
        structureAttachments: apiData.metadata?.structure?.attachments?.length || 0
      }
    });
    
    // Fetch email content from S3 or use direct content (backward compatibility)
    let emailContent = null;
    
    if (apiData.content) {
      // Old format: content is directly in the API response
      emailContent = apiData.content;
      console.log(`✅ Email content from API response (${emailContent.length} characters)`);
    } else if (apiData.contentUrl) {
      // New format: fetch from S3
      console.log(`📦 Fetching email content from S3 URL: ${apiData.contentUrl.substring(0, 100)}...`);
      const contentResponse = await fetch(apiData.contentUrl, {
        method: 'GET',
        mode: 'cors',
        cache: 'no-cache'
      });
      
      console.log(`📦 S3 response status: ${contentResponse.status} ${contentResponse.statusText}`);
      
      if (!contentResponse.ok) {
        const errorText = await contentResponse.text();
        console.error(`❌ Failed to fetch from S3:`, {
          status: contentResponse.status,
          statusText: contentResponse.statusText,
          body: errorText.substring(0, 200)
        });
        throw new Error(`Failed to fetch email content from S3: ${contentResponse.status}`);
      }
      
      emailContent = await contentResponse.text();
      console.log(`✅ Email content fetched from S3 (${emailContent.length} characters)`);
    } else {
      console.error(`❌ No content URL or content available in API response`);
      throw new Error('No content URL or content available');
    }
    
    // Fetch attachments from S3 if any
    const attachments = [];
    if (apiData.attachments && apiData.attachments.length > 0) {
      console.log(`📎 Fetching ${apiData.attachments.length} attachments from S3...`);
      for (let i = 0; i < apiData.attachments.length; i++) {
        const attachment = apiData.attachments[i];
        console.log(`📎 Attachment ${i + 1}/${apiData.attachments.length}:`, {
          filename: attachment.filename,
          contentType: attachment.contentType,
          size: attachment.size,
          hasUrl: !!attachment.url,
          hasContent: !!attachment.content,
          isInline: attachment.isInline
        });
        
        try {
          if (attachment.content) {
            // Attachment content already included (old format - embedded content)
            console.log(`✅ Attachment ${i + 1} has content embedded`);
            attachments.push(attachment);
          } else if (attachment.url) {
            // Use presigned S3 URL directly for all attachments (no fetch/conversion needed)
            // This is more reliable and avoids CORS/memory issues
            console.log(`📦 Using presigned URL for attachment ${i + 1} (size: ${attachment.size || 'unknown'}, URL: ${attachment.url.substring(0, 100)}...)`);
            attachments.push(attachment);
          } else {
            console.warn(`⚠️ Attachment ${i + 1} has no URL or content`);
          }
        } catch (attError) {
          console.error(`❌ Error fetching attachment ${i + 1}:`, attError);
        }
      }
      console.log(`✅ Successfully fetched ${attachments.length}/${apiData.attachments.length} attachments`);
    } else {
      console.log(`📎 No attachments to fetch (apiData.attachments: ${apiData.attachments?.length || 0})`);
    }
    
    // Combine metadata from API with content from S3
    const fullEmail = normalizeEmailAddressHeaders({
      id: emailId,
      ...apiData.metadata,
      content: emailContent
    });
    
    // Add attachments to email object (both top-level and structure for compatibility)
    if (attachments.length > 0) {
      fullEmail.attachments = attachments;
      if (fullEmail.structure) {
        fullEmail.structure.attachments = attachments;
      } else {
        // Create structure if it doesn't exist
        fullEmail.structure = { attachments: attachments };
      }
    }
    
    // Update cache with full content (in-memory only)
    // Use the folder parameter that was passed in
    emailCache.updateEmailWithContent(folder, emailId, fullEmail);
    
    console.log(`📧 Full email content loaded from S3: ${emailId}`);
    return fullEmail;
    
  } catch (error) {
    console.error(`📧 Error fetching email content from S3:`, error);
    return null;
  }
}

async function showEmailView(email) {
  console.log('📧 showEmailView called with email:', {
    id: email.id,
    subject: email.subject,
    from: email.from,
    hasContent: !!email.content,
    hasContentS3Key: !!email.contentS3Key,
    contentS3Key: email.contentS3Key,
    hasAttachments: email.hasAttachments,
    attachmentCount: email.attachmentCount,
    hasStructure: !!email.structure,
    structureAttachments: email.structure?.attachments?.length || 0,
    attachmentsS3: email.attachmentsS3?.length || 0,
    contentType: email.contentType,
    messageId: email.messageId
  });
  
  hideAllSections();
  emailViewSection.classList.remove('hidden');
  appContainer.classList.add('email-view-mode');
  viewingEmail = email;
  composing = false;
  replyingTo = null;
  resetComposeQuoteUi();
  
  // Hide footer when viewing individual email
  footer.style.display = 'none';
  
  // Remove scroll listener when viewing email
  removeScrollListener();
  
  // Populate email details
  emailSubject.textContent = email.subject || '(No subject)';
  emailFrom.textContent = email.from;
  renderRecipientDetails(email);
  emailDate.textContent = new Date(email.timestamp).toLocaleString();
  // Mail cached before Cc was kept has none on its record: read it once.
  loadCcIfMissing(email, currentFolder).then(() => {
    if (!viewingEmail || viewingEmail.id !== email.id) return;
    if (viewingEmail !== email && viewingEmail.cc === undefined) viewingEmail.cc = email.cc;
    renderRecipientDetails(viewingEmail);
  });

  // Clear attachments header
  if (emailAttachmentsHeader) {
    emailAttachmentsHeader.innerHTML = '';
  }
  
  // Show loading state
  emailContent.innerHTML = '<div class="loading">Loading email content...</div>';
  
  // Check if email has contentS3Key (needs to be loaded from S3)
  // Also check if email has no content at all (might be old email or needs loading)
  // Old emails might have messageId pointing to SES S3 location but no contentS3Key
  let fullEmail = email;
  
  const hasContentS3Key = !!email.contentS3Key;
  const hasContent = !!email.content && email.content.length > 0;
  const hasMessageId = !!email.messageId;
  const hasLoadedAttachments = (email.attachments && email.attachments.length > 0) ||
    (email.structure?.attachments && email.structure.attachments.length > 0);
  // Ingest used to store hasAttachments:false after stripping PDFs. If we already
  // have the text body cached, skip loadEmail and the viewer never recovers them.
  // One attempt per in-memory record when metadata says no attachments.
  const needsAttachmentRecovery = hasMessageId && !hasLoadedAttachments &&
    email.hasAttachments === false && !email._attachmentsChecked;
  
  // Need to load if:
  // 1. Has contentS3Key but no content, OR
  // 2. No content at all (might be old email that needs loading from SES location), OR
  // 3. Attachment metadata is empty but a raw SES object may still have parts
  const needsLoading = (hasContentS3Key && !hasContent) || (!hasContent && hasMessageId) || needsAttachmentRecovery;
  
  console.log(`📧 Email loading check:`, {
    needsLoading: needsLoading,
    hasContentS3Key: hasContentS3Key,
    hasContent: hasContent,
    hasMessageId: hasMessageId,
    messageId: email.messageId,
    hasAttachments: email.hasAttachments,
    contentS3Key: email.contentS3Key
  });
  
  if (needsLoading) {
    console.log(`📧 Email needs content loaded, calling loadEmailFromS3...`);
    const folder = currentFolder === 'inbox' ? 'inbox' : 'sent';
    const loadedEmail = await loadEmailFromS3(email.id, folder);
    
    console.log(`📧 loadEmailFromS3 returned:`, {
      success: !!loadedEmail,
      hasContent: !!loadedEmail?.content,
      contentLength: loadedEmail?.content?.length || 0,
      hasAttachments: loadedEmail?.structure?.attachments?.length || 0
    });
    
    const loadedHasAttachments = !!(loadedEmail?.attachments?.length || loadedEmail?.structure?.attachments?.length);
    if (loadedEmail && loadedEmail.content) {
      fullEmail = loadedEmail;
      console.log(`✅ Using loaded email with content length: ${fullEmail.content?.length || 0}`);
    } else if (loadedEmail && loadedHasAttachments) {
      // Body fetch can fail CORS even when loadEmail already returned attachment URLs.
      fullEmail = loadedEmail;
      console.warn(`⚠️ Email body missing after loadEmail; rendering ${loadedEmail.attachments?.length || loadedEmail.structure?.attachments?.length} attachment(s)`);
    } else if (!email.content) {
      // Failed to load from S3 and no content available
      console.error(`❌ Failed to load email content and no fallback content available`);
      emailContent.innerHTML = '<div class="error">Failed to load email content. The email may need to be reprocessed. Please contact support.</div>';
      return;
    } else {
      console.log(`⚠️ Failed to load from S3, but using existing content (backward compatibility)`);
    }
  } else {
    console.log(`📧 Email already has content, using directly (length: ${email.content?.length || 0})`);
  }
  
  // Keep viewingEmail in sync with what is actually rendered: the loaded email
  // carries the attachments array the gcal import click handler reads.
  if (fullEmail !== email && !fullEmail.headers && email.headers) {
    fullEmail = { ...fullEmail, headers: email.headers };
  }
  if (fullEmail !== email && !fullEmail.cc && email.cc !== undefined) {
    fullEmail = { ...fullEmail, cc: email.cc };
  }
  viewingEmail = fullEmail;
  renderRecipientDetails(fullEmail);

  console.log(`📧 Final email data for display:`, {
    hasContent: !!fullEmail.content,
    contentLength: fullEmail.content?.length || 0,
    hasAttachments: fullEmail.hasAttachments,
    structureAttachments: fullEmail.structure?.attachments?.length || 0,
    contentType: fullEmail.contentType
  });
  
  // Build email content with attachments
  let contentHtml = '';
  
  console.log(`📧 Building email HTML:`, {
    hasAttachments: fullEmail.hasAttachments,
    structureAttachments: fullEmail.structure?.attachments?.length || 0,
    hasContent: !!fullEmail.content,
    contentLength: fullEmail.content?.length || 0
  });
  
  // Display attachments in header section (not in content)
  // Check both top-level attachments (from API) and structure.attachments (old format)
  const attachmentsToShow = fullEmail.attachments || fullEmail.structure?.attachments || [];
  console.log(`📎 Attachments to display: ${attachmentsToShow.length}`);
  console.log(`📎 Attachment sources:`, {
    hasTopLevelAttachments: !!fullEmail.attachments,
    topLevelCount: fullEmail.attachments?.length || 0,
    hasStructureAttachments: !!fullEmail.structure?.attachments,
    structureCount: fullEmail.structure?.attachments?.length || 0
  });
  
  if (attachmentsToShow.length > 0) {
    let attachmentsHtml = '<div class="email-attachments">';
    attachmentsHtml += '<div class="email-attachments-label">Attachments:</div>';
    attachmentsHtml += '<div class="email-attachments-list">';
    
    attachmentsToShow.forEach((attachment, index) => {
      const filename = attachment.filename || `attachment-${index + 1}`;
      const size = attachment.size ? ` (${formatFileSize(attachment.size)})` : '';
      const escapedFilename = filename.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
      const isIcs = isIcsAttachment(attachment);
      const gcalConfigured = isGoogleCalendarConfigured(config);

      let inner = '';
      if (attachment.url) {
        inner = `<a href="${attachment.url}" download="${escapedFilename}" class="attachment-link" target="_blank">📎 ${filename}${size}</a>`;
      } else if (attachment.content) {
        const mimeType = attachment.contentType || 'application/octet-stream';
        let base64Content;
        try {
          if (attachment.encoding === 'base64') {
            base64Content = attachment.content;
          } else {
            const utf8Bytes = new TextEncoder().encode(attachment.content);
            base64Content = btoa(String.fromCharCode(...utf8Bytes));
          }
          const dataUrl = `data:${mimeType};base64,${base64Content}`;
          inner = `<a href="${dataUrl}" download="${escapedFilename}" class="attachment-link">📎 ${filename}${size}</a>`;
        } catch (e) {
          console.warn('Failed to encode attachment as base64:', e);
          inner = `<span class="attachment-text">📎 ${filename}${size} (text content available)</span>`;
        }
      } else {
        inner = `<span class="attachment-missing">📎 ${filename}${size} (content not available)</span>`;
      }

      let extra = '';
      if (isIcs) {
        extra += `<div class="ics-event-details" data-ics-preview-root="${index}"><span class="ics-preview-placeholder">Reading invitation…</span></div>`;
        if (gcalConfigured) {
          extra += `<div class="ics-gcal-row" data-gcal-ics-index="${index}"><span class="gcal-ics-status"></span></div>`;
        }
      }
      const wrapClass = isIcs ? 'attachment-item attachment-item-ics' : 'attachment-item';
      const mainWrapOpen = isIcs ? '<div class="attachment-ics-main">' : '';
      const mainWrapClose = isIcs ? '</div>' : '';
      attachmentsHtml += `<div class="${wrapClass}">${mainWrapOpen}${inner}${mainWrapClose}${extra}</div>`;
    });
    
    attachmentsHtml += '</div></div>';
    
    // Add to header section
    if (emailAttachmentsHeader) {
      emailAttachmentsHeader.innerHTML = attachmentsHtml;
      void hydrateIcsAttachmentsUi(attachmentsToShow);
    }
  } else {
    // Clear attachments header if no attachments
    if (emailAttachmentsHeader) {
      emailAttachmentsHeader.innerHTML = '';
    }
  }
  
  // Add the main email content
  contentHtml += '<div class="email-body">';
  let bodyContent = extractAndDisplayEmailBody(fullEmail);
  // Resolve cid: (Content-ID) references to inline images; use stable inline URL when available for caching
  const attachmentsForCid = fullEmail.attachments || fullEmail.structure?.attachments || [];
  bodyContent = replaceCidReferencesInHtml(bodyContent, attachmentsForCid, config.apiEndpoint);
  console.log(`📧 Email body content:`, {
    hasContent: !!bodyContent,
    contentLength: bodyContent?.length || 0,
    contentType: fullEmail.contentType,
    preview: bodyContent?.substring(0, 200) || '(empty)'
  });
  
  if (!bodyContent || bodyContent.trim().length === 0) {
    console.warn(`⚠️ Email body content is empty!`);
    contentHtml += '<div class="warning">Email content is empty or could not be loaded.</div>';
  } else {
    contentHtml += bodyContent;
  }
  contentHtml += '</div>';
  
  console.log(`📧 Final HTML to render:`, {
    totalLength: contentHtml.length,
    hasAttachments: contentHtml.includes('attachments-section'),
    hasBody: contentHtml.includes('email-body'),
    attachmentCount: (contentHtml.match(/attachment-link/g) || []).length
  });
  
  emailContent.innerHTML = contentHtml;
  
  console.log(`✅ Email view rendered successfully`);
}

// ---------------------------------------------------------------------------
// Compose and reply
// ---------------------------------------------------------------------------

const PLAIN_TEXT_BLOCK_TAGS = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DIV', 'DL', 'DT', 'FIGURE', 'FOOTER',
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE',
  'SECTION', 'TABLE', 'TR', 'UL'
]);
const PLAIN_TEXT_SKIP_TAGS = new Set(['STYLE', 'SCRIPT', 'HEAD', 'TITLE', 'TEMPLATE']);

const HTML_TAG_HINT = /<\/?(?:html|body|div|p|br|span|table|tr|td|a|b|i|u|strong|em|ul|ol|li|img|blockquote|h[1-6]|font|center|pre|hr|style|head)(?:\s[^<>]*)?\/?>/i;

function looksLikeHtml(value) {
  return typeof value === 'string' && HTML_TAG_HINT.test(value);
}

// Whether a stored mail body is HTML: its declared type decides, and the
// content is only inspected when no type was recorded.
function emailBodyIsHtml(email) {
  const declared = String(email?.headers?.content_type || email?.contentType || '').toLowerCase();
  if (declared.includes('text/html')) return true;
  if (declared.includes('text/plain')) return false;
  return looksLikeHtml(email?.content);
}

// Sanitized HTML that is safe to put in this page and in an outgoing mail.
// <style> blocks are dropped so a quoted mail cannot restyle the composer.
function sanitizeHtmlFragment(html) {
  if (typeof DOMPurify === 'undefined') {
    return escapeHtml(html || '');
  }
  return DOMPurify.sanitize(html || '', {
    ADD_ATTR: ['target'],
    FORBID_TAGS: ['script', 'style', 'object', 'embed', 'applet', 'form', 'input', 'button', 'textarea', 'select', 'iframe', 'link', 'meta', 'base', 'head', 'title'],
    ALLOW_DATA_ATTR: false,
    SANITIZE_DOM: true,
    KEEP_CONTENT: true
  });
}

// Text of a DOM tree with line breaks where a reader sees them. Works on
// detached and hidden nodes, where innerText does not.
function nodeToPlainText(root) {
  let out = '';
  const breakLine = () => {
    if (out && !out.endsWith('\n')) out += '\n';
  };
  const walk = (node, pre) => {
    if (node.nodeType === Node.TEXT_NODE) {
      let text = node.nodeValue || '';
      if (!pre) {
        text = text.replace(/[ \t\r\n\f]+/g, ' ');
        if (!out || /[\n ]$/.test(out)) text = text.replace(/^ /, '');
      }
      out += text;
      return;
    }
    if (node.nodeType === Node.DOCUMENT_FRAGMENT_NODE) {
      node.childNodes.forEach((child) => walk(child, pre));
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const tag = node.tagName;
    if (PLAIN_TEXT_SKIP_TAGS.has(tag)) return;
    if (tag === 'BR') {
      out += '\n';
      return;
    }
    const block = PLAIN_TEXT_BLOCK_TAGS.has(tag);
    if (block) breakLine();
    if (tag === 'LI') out += '- ';
    node.childNodes.forEach((child) => walk(child, pre || tag === 'PRE'));
    if (tag === 'TD' || tag === 'TH') out += ' ';
    if (block) {
      breakLine();
      if (tag === 'P') out += '\n';
    }
  };
  walk(root, false);
  return out
    .replace(/ /g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function htmlToPlainText(html, isHtml = looksLikeHtml(html)) {
  if (!html) return '';
  const source = String(html);
  if (!isHtml) {
    return source.replace(/\r\n/g, '\n').replace(/ /g, ' ').trim();
  }
  // A template's content is inert: nothing in it loads or runs.
  const template = document.createElement('template');
  template.innerHTML = sanitizeHtmlFragment(source);
  return nodeToPlainText(template.content);
}

function quotePlainText(text) {
  const normalized = String(text || '').replace(/\r\n/g, '\n');
  if (!normalized) return '';
  return normalized.split('\n').map(line => (line ? `> ${line}` : '>')).join('\n');
}

function rfcMessageIdFromEmail(email) {
  if (!email) return '';
  const headers = email.headers || {};
  let raw = headers.message_id || headers['message-id'] || '';
  if (!raw && typeof email.messageId === 'string' && email.messageId.includes('@')) {
    raw = email.messageId;
  }
  raw = String(raw).trim();
  // An id without "@" is a storage key, not something a mail client can thread on.
  if (!raw || !raw.includes('@')) return '';
  if (!raw.startsWith('<')) raw = `<${raw}`;
  if (!raw.endsWith('>')) raw = `${raw}>`;
  return raw;
}

function referencesFromEmail(email, inReplyTo) {
  const headers = email?.headers || {};
  const existing = String(headers.references || '').replace(/\s+/g, ' ').trim();
  if (!existing) return inReplyTo || '';
  if (!inReplyTo || existing.includes(inReplyTo)) return existing;
  return `${existing} ${inReplyTo}`;
}

function extractEmailAddress(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const angled = raw.match(/<([^>]+)>/);
  const candidate = (angled ? angled[1] : raw).trim();
  const match = candidate.match(/[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+/);
  return match ? match[0] : candidate;
}

function ownEmailAddress() {
  return username ? `${username}@${config.domain || 'example.com'}`.toLowerCase() : '';
}

// Who a reply goes to: the Reply-To address when the sender set one, the
// sender otherwise, and the original recipient when replying to our own mail.
function replyRecipientFor(email) {
  const headers = email?.headers || {};
  const fromAddress = extractEmailAddress(email?.from).toLowerCase();
  if (fromAddress && fromAddress === ownEmailAddress() && email?.to) {
    return String(email.to).split(',')[0].trim();
  }
  return headers.reply_to || headers['reply-to'] || email?.from || '';
}

// Splits an address header into its entries. A comma inside a quoted name or
// inside angle brackets does not split.
function splitAddressList(value) {
  const entries = [];
  let current = '';
  let inQuote = false;
  let depth = 0;
  for (const ch of String(value || '')) {
    if (ch === '"') inQuote = !inQuote;
    else if (!inQuote && ch === '<') depth++;
    else if (!inQuote && ch === '>') depth = Math.max(0, depth - 1);
    if (!inQuote && depth === 0 && (ch === ',' || ch === ';')) {
      entries.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  entries.push(current);
  return entries.map(entry => entry.trim()).filter(Boolean);
}

// The address of one entry, or '' when the entry is not exactly one address.
function bareAddress(entry) {
  const text = String(entry || '').trim();
  const angled = text.match(/<([^<>]*)>$/);
  const candidate = normalizeEmailAddress((angled ? angled[1] : text).trim()) || '';
  return /^[^\s@<>,;"\x00-\x1f\x7f]+@[^\s@<>,;"\x00-\x1f\x7f]+\.[^\s@<>,;"\x00-\x1f\x7f]+$/.test(candidate) ? candidate : '';
}

// One recipient as it can go in the To field. A name with a bare comma in it
// ("Miller, Hans <h@x.de>") would read as two entries there, so only the
// address is used for those.
function singleRecipientEntry(value) {
  const text = String(value || '').trim();
  if (splitAddressList(text).length === 1 && bareAddress(text)) return text;
  return bareAddress(extractEmailAddress(text)) || text;
}

// Who a reply to everyone goes to, the way Gmail fills it in: the sender and
// the other people in To go in To, the people in Cc stay in Cc, and our own
// address is left out.
function replyAllRecipientsFor(email) {
  const own = ownEmailAddress();
  const seen = new Set(own ? [own] : []);
  // An entry written in a way we cannot read whole (a comment after the
  // address, a group name) still gives up its address: nobody is left out.
  const take = (entries) => {
    const kept = [];
    for (const entry of entries) {
      let text = entry;
      let key = bareAddress(entry).toLowerCase();
      if (!key) {
        text = bareAddress(extractEmailAddress(entry));
        key = text.toLowerCase();
      }
      if (!key || seen.has(key)) continue;
      seen.add(key);
      kept.push(text);
    }
    return kept;
  };
  const fromOwn = !!own && extractEmailAddress(email?.from).toLowerCase() === own;
  const sender = fromOwn ? [] : [singleRecipientEntry(replyRecipientFor(email))];
  let to = take([...sender, ...splitAddressList(email?.to)]);
  let cc = take(splitAddressList(email?.cc));
  if (!to.length && cc.length) {
    to = cc;
    cc = [];
  }
  return { to, cc };
}

function setCcValue(value) {
  if (ccInput) ccInput.value = value;
  if (ccField) ccField.hidden = !value;
  if (showCcBtn) showCcBtn.hidden = !!value;
}

function applyReplyRecipients(email, all) {
  replyAllMode = !!all;
  let to = [singleRecipientEntry(replyRecipientFor(email))];
  let cc = [];
  if (all) {
    const everyone = replyAllRecipientsFor(email);
    if (everyone.to.length) ({ to, cc } = everyone);
  }
  // A page still holding the older markup has no Cc field.
  if (!ccInput) {
    to = [...to, ...cc];
    cc = [];
  }
  toInput.value = to.join(', ');
  setCcValue(cc.join(', '));
}

// To and Cc lines of the open mail, and Reply all when there is more than one
// person to answer.
function renderRecipientDetails(email) {
  emailTo.textContent = email?.to || '';
  const cc = String(email?.cc || '').trim();
  if (emailCc) emailCc.textContent = cc;
  if (emailCcRow) emailCcRow.hidden = !cc;
  if (replyAllBtn) {
    const everyone = replyAllRecipientsFor(email);
    replyAllBtn.hidden = everyone.to.length + everyone.cc.length < 2;
  }
}

async function loadCcIfMissing(email, folder) {
  if (!email || email.cc !== undefined || !userUid || !email.id) return;
  try {
    const snap = await get(ref(db, `${folder === 'inbox' ? 'emails' : 'sent'}/${userUid}/${email.id}/cc`));
    email.cc = snap.exists() ? String(snap.val() || '') : '';
  } catch (error) {
    console.error('Could not read Cc for this mail:', error);
  }
}

function replySubjectFor(email) {
  const subject = String(email?.subject || '').trim();
  return /^re:/i.test(subject) ? subject : `Re: ${subject}`;
}

// A page still holding the older markup has only the plain textarea.
function getEditorHtml() {
  if (bodyEditor) return bodyEditor.innerHTML;
  return escapeHtml(bodyInput?.value || '').replace(/\r?\n/g, '<br>');
}

function getEditorPlain() {
  if (!bodyEditor) return (bodyInput?.value || '').replace(/ /g, ' ').trim();
  return nodeToPlainText(bodyEditor);
}

function setEditorHtml(html) {
  if (bodyEditor) bodyEditor.innerHTML = html || '';
  syncBodyInputFromEditor();
  updateEditorEmptyState();
}

function syncBodyInputFromEditor() {
  if (bodyInput && bodyEditor) bodyInput.value = getEditorPlain();
}

function updateEditorEmptyState() {
  if (!bodyEditor) return;
  const hasBlocks = !!bodyEditor.querySelector('li, img, blockquote, hr');
  bodyEditor.classList.toggle('is-empty', !hasBlocks && !getEditorPlain());
}

function focusEditorAtStart() {
  if (!bodyEditor) return;
  bodyEditor.focus({ preventScroll: true });
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  range.selectNodeContents(bodyEditor);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
}

function normalizeLinkUrl(value) {
  const url = String(value || '').trim();
  if (!url) return '';
  if (/^(https?:|mailto:|tel:)/i.test(url)) return url;
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return '';
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(url)) return `mailto:${url}`;
  return `https://${url}`;
}

function onComposeToolbarClick(e) {
  const btn = e.target.closest('button[data-cmd]');
  if (!btn || !bodyEditor) return;
  e.preventDefault();
  const selection = window.getSelection();
  if (!selection || !selection.rangeCount || !bodyEditor.contains(selection.anchorNode)) {
    bodyEditor.focus();
  }
  const cmd = btn.getAttribute('data-cmd');
  if (cmd === 'createLink') {
    const url = normalizeLinkUrl(window.prompt('Link address:'));
    if (url) {
      const current = window.getSelection();
      if (current && current.isCollapsed) {
        const link = document.createElement('a');
        link.href = url;
        link.textContent = url;
        document.execCommand('insertHTML', false, link.outerHTML);
      } else {
        document.execCommand('createLink', false, url);
      }
    }
  } else if (cmd === 'formatBlock') {
    document.execCommand('formatBlock', false, btn.getAttribute('data-value') || 'blockquote');
  } else {
    document.execCommand(cmd, false, null);
  }
  syncBodyInputFromEditor();
  updateEditorEmptyState();
}

function isTinyTrackingImg(img) {
  const width = parseInt(img.getAttribute('width'), 10);
  const height = parseInt(img.getAttribute('height'), 10);
  const style = img.getAttribute('style') || '';
  const styleWidth = /(?:^|;)\s*width\s*:\s*[01](?:\.0+)?px/i.test(style);
  const styleHeight = /(?:^|;)\s*height\s*:\s*[01](?:\.0+)?px/i.test(style);
  return (width <= 1 && height <= 1) || (styleWidth && styleHeight);
}

// Drop images a reply should not carry: 1px beacons, and cid: references
// to attachments that are not sent along with the reply.
function stripUnsendableImages(html) {
  if (!html) return '';
  const template = document.createElement('template');
  template.innerHTML = html;
  template.content.querySelectorAll('img').forEach((img) => {
    const src = (img.getAttribute('src') || '').trim().toLowerCase();
    if (!src || src.startsWith('cid:') || isTinyTrackingImg(img)) img.remove();
  });
  return template.innerHTML;
}

function originalContentToSanitizedHtml(content, isHtml = looksLikeHtml(content)) {
  if (!content) return '';
  if (isHtml) {
    return stripUnsendableImages(sanitizeHtmlFragment(content));
  }
  return escapeHtml(String(content).replace(/\r\n/g, '\n')).replace(/\n/g, '<br>');
}

function formatQuoteAttribution(email) {
  const from = String(email?.from || '').trim();
  const date = email?.timestamp ? new Date(email.timestamp) : null;
  if (date && !isNaN(date.getTime())) {
    const day = date.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
    const time = date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    return `On ${day} at ${time} ${from} wrote:`.replace(/\s+/g, ' ');
  }
  return from ? `${from} wrote:` : 'Original message:';
}

function setQuoteExpanded(expanded) {
  if (!quoteToggle || !originalQuoteEl) return;
  quoteToggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  const label = expanded ? 'Hide quoted text' : 'Show quoted text';
  quoteToggle.title = label;
  quoteToggle.setAttribute('aria-label', label);
  originalQuoteEl.hidden = !expanded;
}

function resetComposeQuoteUi() {
  composeQuoteState = null;
  if (quoteToggle) quoteToggle.hidden = true;
  if (originalQuoteEl) {
    originalQuoteEl.hidden = true;
    originalQuoteEl.replaceChildren();
  }
  setEditorHtml('');
}

// The quoted original sits under the editor behind a "..." toggle, the way
// Gmail trims it. It is sent with the reply unless the user removes it.
function renderQuote(quote) {
  if (!originalQuoteEl || !quoteToggle) return;
  originalQuoteEl.replaceChildren();

  const head = document.createElement('div');
  head.className = 'original-quote-head';
  const attribution = document.createElement('span');
  attribution.className = 'original-quote-attr';
  attribution.textContent = quote.attribution;
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'compose-link-btn';
  remove.textContent = 'Remove quoted text';
  remove.addEventListener('click', () => {
    if (composeQuoteState) composeQuoteState.include = false;
    quoteToggle.hidden = true;
    originalQuoteEl.hidden = true;
    originalQuoteEl.replaceChildren();
    bodyEditor?.focus();
  });
  head.appendChild(attribution);
  head.appendChild(remove);

  const body = document.createElement('div');
  body.className = 'original-quote-body';
  body.innerHTML = quote.html;

  originalQuoteEl.appendChild(head);
  originalQuoteEl.appendChild(body);
  quoteToggle.hidden = false;
  setQuoteExpanded(false);
}

function buildOutgoingBodies(userHtml, userPlain, quote) {
  let htmlBody = `<div dir="ltr">${stripUnsendableImages(sanitizeHtmlFragment(userHtml))}</div>`;
  let body = userPlain;
  if (quote && quote.include) {
    htmlBody += `<br><div class="gmail_quote"><div dir="ltr" class="gmail_attr">${escapeHtml(quote.attribution)}<br></div>`
      + `<blockquote class="gmail_quote" style="margin:0 0 0 .8ex;border-left:1px solid #ccc;padding-left:1ex">${quote.html}</blockquote></div>`;
    body = `${userPlain}\n\n${quote.attribution}\n${quotePlainText(quote.plain)}`;
  }
  return { body, htmlBody };
}

function composeHasDraft() {
  return composing && !!getEditorPlain();
}

function confirmDiscardDraft() {
  return !composeHasDraft() || window.confirm('Discard this draft?');
}

let toastTimer = null;
let toast = null;
function showToast(message) {
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'vcmail-toast';
    toast.className = 'vcmail-toast';
    toast.setAttribute('role', 'status');
    document.body.appendChild(toast);
  }
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 4000);
}

function setComposeLayout(isReply) {
  composeSection.classList.toggle('reply-inline', isReply);
  appContainer.classList.toggle('compose-mode', !isReply);
  if (subjectField) subjectField.hidden = isReply;
  if (editSubjectBtn) editSubjectBtn.hidden = !isReply;
}

// Close the reply box and stay on the mail it was a reply to.
function closeReplyComposer() {
  composing = false;
  replyingTo = null;
  composeSection.classList.add('hidden');
  composeSection.classList.remove('reply-inline');
  resetComposeQuoteUi();
}

async function showComposeView() {
  const replyTarget = replyingTo;
  const isReply = !!replyTarget;

  if (isReply) {
    // A reply opens under the mail being answered, which stays on screen.
    composeSection.classList.remove('hidden');
  } else {
    hideAllSections();
    composeSection.classList.remove('hidden');
    appContainer.classList.remove('email-view-mode');
  }
  setComposeLayout(isReply);
  composing = true;

  // Hide footer when composing
  footer.style.display = 'none';

  // Remove scroll listener when composing
  removeScrollListener();

  resetComposeQuoteUi();

  if (!isReply) {
    replyAllMode = false;
    toInput.value = '';
    setCcValue('');
    subjectInput.value = '';
    toInput.focus();
    return;
  }

  applyReplyRecipients(replyTarget, replyAllMode);
  subjectInput.value = replySubjectFor(replyTarget);
  focusEditorAtStart();
  composeSection.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

  let source = replyTarget;
  if ((replyTarget.contentS3Key || replyTarget.messageId) && !replyTarget.content) {
    const folder = currentFolder === 'inbox' ? 'inbox' : 'sent';
    const loadedEmail = await loadEmailFromS3(replyTarget.id, folder);
    // The user may have closed this reply, or opened another, while it loaded.
    if (!composing || replyingTo !== replyTarget) return;
    if (loadedEmail && loadedEmail.content) {
      source = { ...replyTarget, ...loadedEmail, headers: loadedEmail.headers || replyTarget.headers };
      replyingTo = source;
    }
  }

  const inReplyTo = rfcMessageIdFromEmail(source);
  const isHtml = emailBodyIsHtml(source);
  composeQuoteState = {
    plain: htmlToPlainText(source.content, isHtml),
    html: originalContentToSanitizedHtml(source.content, isHtml),
    attribution: formatQuoteAttribution(source),
    inReplyTo,
    references: referencesFromEmail(source, inReplyTo),
    include: !!source.content
  };
  if (composeQuoteState.include) renderQuote(composeQuoteState);
}

function hideAllSections() {
  signinSection.classList.add('hidden');
  setupSection.classList.add('hidden');
  inboxSection.classList.add('hidden');
  emailViewSection.classList.add('hidden');
  composeSection.classList.add('hidden');
  composeSection.classList.remove('reply-inline');
  appContainer.classList.remove('compose-mode');
  settingsSection.classList.add('hidden');
}

function showSettingsView() {
  hideAllSections();
  settingsSection.classList.remove('hidden');
  appContainer.classList.remove('email-view-mode');
  
  // Hide footer when viewing settings
  footer.style.display = 'none';
  
  // Remove scroll listener when viewing settings
  removeScrollListener();
  
  // Update settings information
  updateSettingsInfo();
  refreshUsersPanel();
}

function updateSettingsInfo() {
  // Update storage information
  const quotaInfo = document.getElementById('quota-info');
  const usageInfo = document.getElementById('usage-info');
  const availableInfo = document.getElementById('available-info');
  const localstorageInfo = document.getElementById('localstorage-info');
  const cacheInfo = document.getElementById('cache-info');
  
  // Storage quota information (simplified)
  if (navigator.storage && navigator.storage.estimate) {
    navigator.storage.estimate().then(estimate => {
      if (quotaInfo) quotaInfo.textContent = `${(estimate.quota / 1024 / 1024).toFixed(1)}MB`;
      if (usageInfo) usageInfo.textContent = `${(estimate.usage / 1024 / 1024).toFixed(1)}MB`;
      if (availableInfo && estimate.quota) {
        const available = estimate.quota - estimate.usage;
        availableInfo.textContent = `${(available / 1024 / 1024).toFixed(1)}MB`;
      }
    }).catch(() => {
      if (quotaInfo) quotaInfo.textContent = 'Not available';
      if (usageInfo) usageInfo.textContent = 'Not available';
      if (availableInfo) availableInfo.textContent = 'Not available';
    });
  } else {
    if (quotaInfo) quotaInfo.textContent = 'Not available';
    if (usageInfo) usageInfo.textContent = 'Not available';
    if (availableInfo) availableInfo.textContent = 'Not available';
  }
  
  // localStorage usage
  let localStorageSize = 0;
  try {
    for (let key in localStorage) {
      if (localStorage.hasOwnProperty(key)) {
        localStorageSize += localStorage[key].length + key.length;
      }
    }
    if (localstorageInfo) localstorageInfo.textContent = `${(localStorageSize / 1024).toFixed(1)}KB`;
  } catch (e) {
    if (localstorageInfo) localstorageInfo.textContent = 'Not available';
  }
  
  // Email cache information
  const stats = emailCache.getStats();
  const totalCached = stats.inbox.count + stats.sent.count;
  if (cacheInfo) cacheInfo.textContent = `${totalCached} emails (${stats.inbox.count} inbox, ${stats.sent.count} sent)`;
  
  // Update account information
  const accountEmail = document.getElementById('account-email');
  const accountUid = document.getElementById('account-uid');
  
  if (accountEmail) {
    accountEmail.textContent = userEmailDisplay?.textContent || userEmail || 'Not available';
  }
  if (accountUid) {
    accountUid.textContent = userUid || 'Not available';
  }

  updateCalendarSettingsPanel();
}

// Event listeners for settings
if (backToInboxSettingsBtn) {
  backToInboxSettingsBtn.addEventListener('click', () => {
    showInboxView();
  });
}

if (clearCacheBtn) {
  clearCacheBtn.addEventListener('click', async () => {
    if (confirm('Are you sure you want to clear the email cache? This will remove all locally stored emails.')) {
      console.log('🧹 Clearing email cache...');
      emailCache.clear();
      
      // Also clear the counts to force reload
      totalInboxCount = 0;
      totalSentCount = 0;
      
      updateSettingsInfo();
      
      // Force reload emails from Firebase
      console.log('🔄 Reloading emails after cache clear...');
      if (currentFolder === 'inbox') {
        await loadInbox(false);
      } else {
        await loadSentEmails(false);
      }
      
      console.log('✅ Cache cleared and emails reloaded');
      alert('Email cache cleared and reloaded successfully!');
    }
  });
}

if (refreshStorageBtn) {
  refreshStorageBtn.addEventListener('click', () => {
    updateSettingsInfo();
  });
}

const calendarConnectBtn = document.getElementById('calendar-connect-btn');
const calendarDisconnectBtn = document.getElementById('calendar-disconnect-btn');
if (calendarConnectBtn) {
  calendarConnectBtn.addEventListener('click', async () => {
    const clientId = getGoogleOAuthClientId(config);
    try {
      calendarConnectBtn.disabled = true;
      await connectGoogleCalendar(clientId);
      updateCalendarSettingsPanel();
    } catch (err) {
      alert(err.message || 'Could not connect Google Calendar');
    } finally {
      calendarConnectBtn.disabled = false;
    }
  });
}
if (calendarDisconnectBtn) {
  calendarDisconnectBtn.addEventListener('click', () => {
    disconnectGoogleCalendar();
    updateCalendarSettingsPanel();
  });
}

const gcalTargetSelect = document.getElementById('gcal-target-calendar-select');
if (gcalTargetSelect) {
  gcalTargetSelect.addEventListener('change', () => {
    setTargetCalendarId(gcalTargetSelect.value);
  });
}

// Folder management
function switchToFolder(folder) {
  currentFolder = folder;
  
  // Update tab states
  inboxTab.classList.toggle('active', folder === 'inbox');
  sentTab.classList.toggle('active', folder === 'sent');
  
  // Load appropriate emails
  if (folder === 'inbox') {
    loadInbox();
  } else {
    loadSentEmails();
  }
  
  // Update message count
  updateMessageCount();
}

// Track total counts for accurate message counting
// (Variables declared at top of file to avoid temporal dead zone issues)

function updateMessageCount() {
  const count = currentFolder === 'inbox' ? totalInboxCount : totalSentCount;
  const folderName = currentFolder === 'inbox' ? 'inbox' : 'sent';
  messageCount.textContent = `${count} ${folderName} message${count !== 1 ? 's' : ''}`;
}

// Email management
async function setupUsername() {
  const uname = usernameInput.value.trim().toLowerCase();
  if (!uname.match(/^[a-zA-Z0-9._-]{3,32}$/) || uname.startsWith('.') || uname.endsWith('.') || uname.includes('..')) {
    alert('Invalid username. Use 3-32 letters, numbers, dots, underscores or hyphens, with no dot at either end and no two dots in a row.');
    return;
  }
  
  if (!currentUser) {
    alert('You must be signed in to set up a username.');
    return;
  }
  
  try {
    const idToken = await currentUser.getIdToken();
    // Use relative URL - CloudFront will route /api/* to API Gateway
    const apiEndpoint = config.apiEndpoint || '';
    const response = await fetch(`${apiEndpoint}/api/setupEmail`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${idToken}`
      },
      body: JSON.stringify({ username: uname })
    });
    
    if (!response.ok) {
      let errorMessage = 'Failed to set up username. Please try again.';
      try {
        const data = await response.json();
        if (data?.error) {
          errorMessage = data.error;
        }
      } catch {
        // ignore JSON parse errors
      }
      throw new Error(errorMessage);
    }
    
    const result = await response.json();
    const emailDomain = config.domain || 'example.com';
    if (result.pending) {
      // The domain has an approval gate: no mailbox yet.
      usernameInput.value = '';
      showPendingNotice({ email: result.email || `${uname}@${emailDomain}` });
      return;
    }
    showPendingNotice(null);
    username = result.username || uname;
    userUid = currentUser.uid;
    userEmailDisplay.textContent = result.email || `${username}@${emailDomain}`;
    loadInbox();
    showInboxView();
    
    // Initialize footer
    footer.style.display = 'block';
    updateMessageCount();
  } catch (error) {
    console.error('Error setting up username:', error);
    alert(error.message || 'Failed to set up username. Please try again.');
  }
}

// Normalize an email address by converting Unicode variants (bold, full-width, accented, etc.)
// into plain ASCII characters and stripping any remaining non-ASCII symbols.
function normalizeEmailAddress(input) {
  if (!input || typeof input !== 'string') return input;

  let value = input;

  // Use Unicode normalization (NFKD) when available to fold compatibility characters
  // like full-width or mathematical bold letters back to their ASCII equivalents.
  try {
    if (typeof value.normalize === 'function') {
      value = value.normalize('NFKD');
    }
  } catch (e) {
    // If normalization is not supported, continue with the original string.
  }

  // Strip combining diacritical marks (accents, etc.)
  value = value.replace(/[\u0300-\u036f]/g, '');

  // Map a few common Unicode punctuation variants to ASCII.
  value = value
    .replace(/[\uFF20]/g, '@') // full-width @
    .replace(/[\uFF0E\u2024\uFE52\uFF61]/g, '.') // full-width / dotted variants
    .replace(/[\u2018\u2019\u201B\u2032]/g, "'") // curly/single quotes
    .replace(/[\u201C\u201D\u201F\u2033]/g, '"'); // curly/double quotes

  // Finally, drop any remaining non-ASCII characters.
  value = value.replace(/[^\x00-\x7F]/g, '');

  return value.trim();
}

let sendingEmail = false;

async function sendEmail() {
  if (sendingEmail) return;
  const to = toInput.value.trim();
  const subject = subjectInput.value.trim();
  syncBodyInputFromEditor();
  const userPlain = getEditorPlain();
  if (!userPlain) {
    alert('Please enter a message.');
    return;
  }

  const quoteState = composeQuoteState;
  const replyTarget = replyingTo;
  const isReply = !!replyTarget;
  const { body, htmlBody } = buildOutgoingBodies(getEditorHtml(), userPlain, isReply ? quoteState : null);
  
  // Every entry in To and Cc must be one address: a mistyped one stops the
  // send instead of quietly leaving that person out.
  const seenRecipients = new Set();
  const readRecipients = (value) => {
    const list = [];
    for (const entry of splitAddressList(value)) {
      const address = bareAddress(entry);
      if (!address) return { invalid: entry };
      if (seenRecipients.has(address.toLowerCase())) continue;
      seenRecipients.add(address.toLowerCase());
      list.push(address);
    }
    return { list };
  };
  const toRead = readRecipients(to);
  const ccRead = toRead.invalid ? { list: [] } : readRecipients(ccInput ? ccInput.value : '');
  const invalidEntry = toRead.invalid || ccRead.invalid;
  if (invalidEntry) {
    alert(`"${invalidEntry}" is not a valid email address. Separate several addresses with commas.`);
    return;
  }
  const toList = toRead.list;
  const ccList = ccRead.list;
  if (!toList.length) {
    alert('Please enter a valid email address.');
    return;
  }
  const toLine = toList.join(', ');
  const ccLine = ccList.join(', ');

  sendingEmail = true;
  const sendBtnLabel = sendBtn.textContent;
  sendBtn.disabled = true;
  sendBtn.textContent = 'Sending...';
  try {
    // Get Firebase ID token for authentication
    const idToken = await currentUser.getIdToken();
    
    // Send email via Lambda API
    // Use relative URL - CloudFront will route /api/* to API Gateway
    const apiEndpoint = config.apiEndpoint || '';
    const payload = {
      to: toLine,
      ...(ccLine ? { cc: ccLine } : {}),
      subject: subject,
      body: body,
      domain: config.domain || window.location.hostname.replace(/^mail\./, ''), // Extract domain from hostname
      htmlBody: htmlBody
    };
    if (isReply) {
      const inReplyTo = quoteState?.inReplyTo || rfcMessageIdFromEmail(replyTarget);
      if (inReplyTo) {
        payload.inReplyTo = inReplyTo;
        payload.references = quoteState?.references || inReplyTo;
      }
    }
    const response = await fetch(`${apiEndpoint}/api/sendEmail`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${idToken}`
      },
      body: JSON.stringify(payload)
    });
    
    if (!response.ok) {
      // Check if response is JSON before trying to parse it
      const contentType = response.headers.get('content-type');
      if (contentType && contentType.includes('application/json')) {
        const errorData = await response.json();
        throw new Error(errorData.error || 'Failed to send email');
      } else {
        // Handle non-JSON responses (like HTML error pages)
        const errorText = await response.text();
        console.error('Non-JSON response:', errorText);
        throw new Error(`Server error (${response.status}): The email service is currently unavailable. Please try again later.`);
      }
    }
    
    const result = await response.json();
    console.log('Email sent successfully:', result);
    
    const sentEmail = {
      to: toLine,
      ...(ccLine ? { cc: ccLine } : {}),
      subject: subject,
      timestamp: result.timestamp || Date.now(),
      from: `${username}@${config.domain || 'example.com'}`,
      messageId: result.messageId || result.MessageId || `local_${Date.now()}`
    };

    if (Array.isArray(result.undelivered) && result.undelivered.length) {
      alert(`The message was sent, but it could not be delivered to: ${result.undelivered.join(', ')}. Please send it to them again.`);
    }

    if (result.sentId) {
      // The server has already written the Sent record: show that one.
      emailCache.addEmail('sent', { ...sentEmail, id: result.sentId, read: true });
      totalSentCount++;
    } else {
      // An older server does not say which record it wrote: keep our own copy.
      try {
        const localCopy = { ...sentEmail, content: body, isReply, replyTo: replyTarget ? replyTarget.id : null };
        const sentRef = await push(ref(db, `sent/${userUid}`), localCopy);
        const sentEmailWithId = { ...localCopy, id: sentRef.key, read: true };
        emailCache.addEmail('sent', sentEmailWithId);
        emailCache.updateEmailWithContent('sent', sentRef.key, sentEmailWithId);
        await updateEmailCount('sent', 1);
        totalSentCount++;
      } catch (error) {
        console.error('❌ Error saving to sent folder:', error);
      }
    }

    // A sent reply closes its box and leaves the mail it answered on screen;
    // a new message goes back to the list.
    // If the user moved on while it was sending, leave what they are doing alone.
    if (composing && replyingTo === replyTarget) {
      if (replyTarget && viewingEmail) {
        closeReplyComposer();
      } else {
        showInboxView();
      }
    }
    showToast('Message sent');

  } catch (error) {
    console.error('Error sending email:', error);
    alert('Failed to send email: ' + error.message);
  } finally {
    sendingEmail = false;
    sendBtn.disabled = false;
    sendBtn.textContent = sendBtnLabel;
  }
}

function renderInboxList() {
  inboxList.innerHTML = '';
  
  // Get all cached emails for current folder
  const currentEmails = emailCache.getAllCachedEmails(currentFolder);
  
  console.log(`📧 Rendering ${currentEmails.length} emails for ${currentFolder} folder`);
  
  currentEmails.forEach(email => {
    const li = document.createElement('li');
    li.className = 'email-item';
    // Highlight if unread (only for inbox emails, sent emails are always considered read)
    const isUnread = currentFolder === 'inbox' && email.read !== true;
    if (isUnread) {
      li.classList.add('new-email');
    }
    li.innerHTML = `
      <div class="email-info">
        <div class="email-subject"></div>
        <div class="email-sender"></div>
      </div>
      <div style="display: flex; align-items: center; gap: 8px;">
        <div class="email-date"></div>
        <button class="delete-btn" title="Delete">
          <svg width="20" height="20" viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg">
            <path d="M6 8V15M10 8V15M14 8V15M3 5H17M8 5V3H12V5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </button>
      </div>
    `;
    li.querySelector('.email-subject').textContent = email.subject || '(No subject)';
    li.querySelector('.email-sender').textContent = email.from || '';
    li.querySelector('.email-date').textContent = formatDateForMobile(email.timestamp);
    li.querySelector('.delete-btn').dataset.id = email.id;
    // Delete button event
    li.querySelector('.delete-btn').addEventListener('click', async (e) => {
      e.stopPropagation();
      if (confirm('Delete this email?')) {
        await deleteEmail(email.id);
      }
    });
    // Open email event
    li.addEventListener('click', async (e) => {
      if (e.target.closest('.delete-btn')) return; // Don't open if delete was clicked
      // Mark as read in Firebase if not already (only for inbox emails)
      if (currentFolder === 'inbox' && !email.read) {
        try {
          await set(ref(db, `emails/${userUid}/${email.id}/read`), true);
          email.read = true; // Update local state for immediate UI feedback
          li.classList.remove('new-email');
        } catch (e) {
          console.error('Failed to mark email as read:', e);
        }
      }
      showEmailView(email);
    });
    inboxList.appendChild(li);
  });
  // Show/hide load more button based on cache state
  if (emailCache.hasMore(currentFolder)) {
    loadMoreBtn.classList.remove('hidden');
  } else {
    loadMoreBtn.classList.add('hidden');
  }
}

const LIST_PAGE_SIZE = 20;
const LIST_REFRESH_SIZE = 50;
const LIST_REFRESH_OVERLAP_MS = 30 * 60 * 1000;

async function loadInbox(loadMore = false) {
  if (!userUid) return;
  
  try {
    // Check if we have fresh cached data (unless explicitly loading more)
    if (!loadMore && emailCache.isDataFresh('inbox')) {
      console.log('📧 Using cached inbox data');
      renderInboxList();
      return;
    }

    // Get total count first (only on initial load)
    if (!loadMore) {
      const countSnap = await get(ref(db, `users/${userUid}/emailCounts/inbox`));
      totalInboxCount = countSnap.exists() ? countSnap.val() : 0;
      console.log(`📧 Total inbox count from server: ${totalInboxCount}`);
    }
    
    // What to ask for: the page before the oldest mail we hold, whatever
    // was written since the list was last fetched, or the newest page when
    // the folder was never listed. A refresh reaches back a little before the
    // last fetch: a record is stamped when the mail was received and can be
    // written some time later.
    const { oldest } = emailCache.getTimestampBounds('inbox');
    const listedTo = emailCache.getListedTo('inbox');
    const olderPage = loadMore && !!oldest;
    const refresh = !loadMore && !!listedTo;
    const folderRef = ref(db, `emails/${userUid}`);
    let q;
    if (olderPage) {
      // One extra: the oldest mail we hold comes back with its page.
      q = query(folderRef, orderByChild('timestamp'), endAt(oldest), limitToLast(LIST_PAGE_SIZE + 1));
    } else if (refresh) {
      q = query(folderRef, orderByChild('timestamp'), startAt(listedTo - LIST_REFRESH_OVERLAP_MS), limitToLast(LIST_REFRESH_SIZE));
    } else {
      q = query(folderRef, orderByChild('timestamp'), limitToLast(LIST_PAGE_SIZE));
    }

    const snap = await get(q);
    const list = [];
    snap.forEach(child => list.push({ id: child.key, ...child.val() }));
    list.reverse(); // Most recent first

    // More arrived than one refresh holds: start again from the newest, so the
    // list has no gap in the middle.
    const overflowed = refresh && list.length === LIST_REFRESH_SIZE;
    if (overflowed) emailCache.resetFolder('inbox');

    // Add to cache
    const newEmails = emailCache.addEmails('inbox', list, loadMore);
    emailCache.markDataFresh('inbox');

    // A refresh that finds nothing new says nothing about older mail.
    if (!olderPage && list.length > 0) {
      emailCache.setListedTo('inbox', Math.max(...list.map(item => Number(item.timestamp) || 0)));
    }
    if (olderPage) {
      // A full cache cannot take older mail: stop offering it.
      emailCache.setHasMore('inbox', list.length === LIST_PAGE_SIZE + 1 && !emailCache.isFull('inbox'));
    } else if (!refresh) {
      emailCache.setHasMore('inbox', list.length === LIST_PAGE_SIZE);
    } else if (overflowed) {
      emailCache.setHasMore('inbox', true);
    }

    // Update last email timestamp for real-time updates
    if (list.length > 0) {
      const maxTimestamp = Math.max(...list.map(e => e.timestamp));
      lastEmailTimestamp = Math.max(lastEmailTimestamp, maxTimestamp);
      console.log(`📧 Updated lastEmailTimestamp to: ${lastEmailTimestamp}`);
    }
    
    if (!composing && !viewingEmail) {
      renderInboxList();
    }
    
    // Set up real-time listener after initial load is complete
    if (!emailListener && !loadMore) {
      // Small delay to ensure initial load is complete
      setTimeout(() => {
        setupRealtimeListener();
        console.log('📧 Initial load complete, real-time notifications enabled');
      }, 100);
    }
    
    // Update message count
    updateMessageCount();
    
    console.log(`📧 Loaded ${newEmails} new inbox emails, cache now has ${emailCache.getStats().inbox.count} emails`);
  } catch (error) {
    console.error('Error loading inbox:', error);
  }
}

async function loadSentEmails(loadMore = false) {
  if (!userUid) return;
  
  try {
    // Check if we have fresh cached data (unless explicitly loading more)
    if (!loadMore && emailCache.isDataFresh('sent')) {
      console.log('📤 Using cached sent data');
      renderInboxList();
      return;
    }

    // Get total count first (only on initial load)
    if (!loadMore) {
      const countSnap = await get(ref(db, `users/${userUid}/emailCounts/sent`));
      totalSentCount = countSnap.exists() ? countSnap.val() : 0;
    }
    
    // What to ask for: the page before the oldest mail we hold, whatever
    // was written since the list was last fetched, or the newest page when
    // the folder was never listed. A refresh reaches back a little before the
    // last fetch: a record is stamped when the mail was received and can be
    // written some time later.
    const { oldest } = emailCache.getTimestampBounds('sent');
    const listedTo = emailCache.getListedTo('sent');
    const olderPage = loadMore && !!oldest;
    const refresh = !loadMore && !!listedTo;
    const folderRef = ref(db, `sent/${userUid}`);
    let q;
    if (olderPage) {
      // One extra: the oldest mail we hold comes back with its page.
      q = query(folderRef, orderByChild('timestamp'), endAt(oldest), limitToLast(LIST_PAGE_SIZE + 1));
    } else if (refresh) {
      q = query(folderRef, orderByChild('timestamp'), startAt(listedTo - LIST_REFRESH_OVERLAP_MS), limitToLast(LIST_REFRESH_SIZE));
    } else {
      q = query(folderRef, orderByChild('timestamp'), limitToLast(LIST_PAGE_SIZE));
    }

    const snap = await get(q);
    const list = [];
    snap.forEach(child => list.push({ id: child.key, ...child.val() }));
    list.reverse(); // Most recent first

    // More arrived than one refresh holds: start again from the newest, so the
    // list has no gap in the middle.
    const overflowed = refresh && list.length === LIST_REFRESH_SIZE;
    if (overflowed) emailCache.resetFolder('sent');

    // Add to cache
    const newEmails = emailCache.addEmails('sent', list, loadMore);
    emailCache.markDataFresh('sent');

    // A refresh that finds nothing new says nothing about older mail.
    if (!olderPage && list.length > 0) {
      emailCache.setListedTo('sent', Math.max(...list.map(item => Number(item.timestamp) || 0)));
    }
    if (olderPage) {
      // A full cache cannot take older mail: stop offering it.
      emailCache.setHasMore('sent', list.length === LIST_PAGE_SIZE + 1 && !emailCache.isFull('sent'));
    } else if (!refresh) {
      emailCache.setHasMore('sent', list.length === LIST_PAGE_SIZE);
    } else if (overflowed) {
      emailCache.setHasMore('sent', true);
    }

    if (!composing && !viewingEmail) {
      renderInboxList();
    }
    
    // Update message count
    updateMessageCount();
    
    console.log(`📤 Loaded ${newEmails} new sent emails, cache now has ${emailCache.getStats().sent.count} emails`);
  } catch (error) {
    console.error('Error loading sent emails:', error);
  }
}

function setupRealtimeListener() {
  if (!userUid || emailListener) return;
  
  // Use cached timestamp if available, otherwise use the global lastEmailTimestamp
  const listedTo = emailCache.getListedTo('inbox') || lastEmailTimestamp;
  const listenerTimestamp = Math.max(0, listedTo - LIST_REFRESH_OVERLAP_MS);

  console.log(`Setting up real-time email listener (timestamp: ${listenerTimestamp})`);
  
  // Only listen for emails newer than our last known timestamp
  // This prevents onChildAdded from firing for existing emails
  const emailsRef = ref(db, `emails/${userUid}`);
  const realtimeQuery = query(
    emailsRef, 
    orderByChild('timestamp'), 
    startAfter(listenerTimestamp)
  );
  
  emailListener = onChildAdded(realtimeQuery, async (snapshot) => {
    const email = { id: snapshot.key, ...snapshot.val() };
    
    console.log(`📧 New email received: ${email.subject}`);
    
    // The listener reaches back before the last fetch, so it also reports
    // mail that is already listed: only mail we did not hold is news.
    if (!emailCache.addEmail('inbox', email)) return;

    // Update last email timestamp
    lastEmailTimestamp = Math.max(lastEmailTimestamp, Number(email.timestamp) || 0);

    // Show visual indicator for new email
    showNewEmailIndicator(1);

    // Update the inbox if we're viewing it
    if (!composing && !viewingEmail) {
      renderInboxList();
      updateMessageCount();
    }
  });
}

function showNewEmailIndicator(count) {
  // Create or update notification
  let notification = document.getElementById('new-email-notification');
  if (!notification) {
    notification = document.createElement('div');
    notification.id = 'new-email-notification';
    notification.style.cssText = `
      position: fixed;
      top: 20px;
      right: 20px;
      background: #28a745;
      color: white;
      padding: 12px 20px;
      border-radius: 6px;
      box-shadow: 0 4px 12px rgba(0,0,0,0.15);
      z-index: 1000;
      font-weight: 600;
      animation: slideIn 0.3s ease-out;
    `;
    
    // Add CSS animation
    const style = document.createElement('style');
    style.textContent = `
      @keyframes slideIn {
        from { transform: translateX(100%); opacity: 0; }
        to { transform: translateX(0); opacity: 1; }
      }
      @keyframes slideOut {
        from { transform: translateX(0); opacity: 1; }
        to { transform: translateX(100%); opacity: 0; }
      }
      .email-item.new-email {
        background-color: #e8f5e8 !important;
        border-left: 4px solid #28a745;
        animation: highlightNew 2s ease-out;
      }
      @keyframes highlightNew {
        0% { background-color: #d4edda; }
        100% { background-color: #e8f5e8; }
      }
    `;
    document.head.appendChild(style);
    
    document.body.appendChild(notification);
  }
  
  notification.textContent = `📧 ${count} new email${count > 1 ? 's' : ''} received!`;
  
  // Auto-hide after 3 seconds
  setTimeout(() => {
    if (notification.parentNode) {
      notification.style.animation = 'slideOut 0.3s ease-out';
      setTimeout(() => {
        if (notification.parentNode) {
          notification.parentNode.removeChild(notification);
        }
      }, 300);
    }
  }, 3000);
}

// Load more button event listener
loadMoreBtn.addEventListener('click', async () => {
  if (currentFolder === 'inbox') {
    await loadInbox(true);
  } else {
    await loadSentEmails(true);
  }
});

// Infinite scroll functionality
let isLoadingMore = false;

function handleScroll() {
  if (isLoadingMore || !emailCache.hasMore(currentFolder)) return;
  
  const scrollTop = window.pageYOffset || document.documentElement.scrollTop;
  const windowHeight = window.innerHeight;
  const documentHeight = document.documentElement.scrollHeight;
  
  // Load more when user is near the bottom (within 100px)
  if (scrollTop + windowHeight >= documentHeight - 100) {
    loadMoreEmails();
  }
}

async function loadMoreEmails() {
  if (isLoadingMore) return;
  
  isLoadingMore = true;
  loadMoreBtn.textContent = 'Loading...';
  
  try {
    if (currentFolder === 'inbox') {
      await loadInbox(true);
    } else {
      await loadSentEmails(true);
    }
  } finally {
    isLoadingMore = false;
    loadMoreBtn.textContent = 'Load More';
  }
}

// Add scroll listener when showing inbox view
function addScrollListener() {
  window.addEventListener('scroll', handleScroll);
}

function removeScrollListener() {
  window.removeEventListener('scroll', handleScroll);
}

// Auth state management
initDomainAdmin({ getUser: () => currentUser, apiEndpoint: config.apiEndpoint || '' });

onAuthStateChanged(auth, async (user) => {
  console.log('Auth state changed:', user ? `User logged in (UID: ${user.uid})` : 'User logged out');
  currentUser = user;
  
  if (!user) {
    console.log('No user, showing signin view');
    userUid = null;
    username = null;
    
    // Clear cache and clean up listeners
    emailCache.clear();
    removeScrollListener();
    if (emailListener) {
      emailListener();
      emailListener = null;
    }
    lastEmailTimestamp = 0;
    
    showSigninView();
    return;
  }
  
  console.log('User authenticated, checking profile...');
  console.log('User UID:', user.uid);
  console.log('User email:', user.email);
  
  try {
    // Try to find username - use a more defensive approach
    // First check if we can access the users path
    const profileRef = ref(db, `users/${user.uid}/profile`);
    console.log('Attempting to read profile from:', `users/${user.uid}/profile`);
    
    const profileSnap = await get(profileRef);
    console.log('Profile snapshot exists:', profileSnap.exists());
    console.log('Profile snapshot:', profileSnap.exists() ? profileSnap.val() : 'No profile found');
    
    if (profileSnap.exists() && profileSnap.val().username) {
      username = profileSnap.val().username;
      userUid = user.uid;
      userEmailDisplay.textContent = profileSnap.val().email;
      console.log('Found existing profile, loading inbox...');
      loadInbox();
      showInboxView();
      
      // Initialize footer
      footer.style.display = 'block';
      updateMessageCount();
    } else {
      console.log('No profile found, user needs to set up username');
      showSetupView();
    }
  } catch (error) {
    console.error('Error checking user setup:', error);
    console.log('Error details:', error.message, error.code);
    console.log('Error stack:', error.stack);
    
    // Permission denied usually means:
    // 1. Firebase rules aren't deployed (most common)
    // 2. User doesn't have permission to read their own profile (rules issue)
    // In either case, show setup view as fallback
    if (error.code === 'PERMISSION_DENIED' || error.code === 'permission-denied' || error.message.includes('Permission denied')) {
      console.warn('⚠️ Permission denied when checking profile. This usually means:');
      console.warn('   1. Firebase database rules are not deployed');
      console.warn('   2. Run: npm run deploy-rules');
      console.warn('   3. Or check Firebase Console > Realtime Database > Rules');
      console.log('Showing setup view as fallback...');
      showSetupView();
    } else {
      // For other errors, still show setup view as safe fallback
      console.log('Unexpected error, showing setup view');
      showSetupView();
    }
  }
}); 

// Helper function to update email count
async function updateEmailCount(type, delta) {
  if (!userUid) return;
  try {
    const countRef = ref(db, `users/${userUid}/emailCounts/${type}`);
    const currentSnap = await get(countRef);
    const currentCount = currentSnap.exists() ? currentSnap.val() : 0;
    const newCount = Math.max(0, currentCount + delta);
    await set(countRef, newCount);
    console.log(`✅ Updated ${type} email count: ${currentCount} → ${newCount}`);
  } catch (error) {
    console.error(`Failed to update ${type} email count:`, error);
  }
}

// Add deleteEmail function
async function deleteEmail(emailId) {
  if (!userUid || !emailId) return;
  try {
    // Delete from Firebase
    if (currentFolder === 'inbox') {
      await set(ref(db, `emails/${userUid}/${emailId}`), null);
      await updateEmailCount('inbox', -1);
      totalInboxCount = Math.max(0, totalInboxCount - 1);
    } else {
      await set(ref(db, `sent/${userUid}/${emailId}`), null);
      await updateEmailCount('sent', -1);
      totalSentCount = Math.max(0, totalSentCount - 1);
    }
    
    // Remove from cache
    emailCache.removeEmail(currentFolder, emailId);
    
    renderInboxList();
    updateMessageCount();
  } catch (error) {
    console.error('Failed to delete email:', error);
    alert('Failed to delete email.');
  }
} 