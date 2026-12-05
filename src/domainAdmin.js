// The "Users" section of Settings, for a domain's superadmin and admins, and
// the "waiting for approval" notice for someone whose request is pending.
// The server decides everything (api/domainAdmin.js); this only draws what it
// returns and sends one action at a time.

let getUser = () => null;
let apiEndpoint = '';

export function initDomainAdmin(options) {
  getUser = options.getUser;
  apiEndpoint = options.apiEndpoint || '';
  const section = document.getElementById('users-settings-section');
  if (section) section.addEventListener('click', onClick);
  const toggle = document.getElementById('users-approval-toggle');
  if (toggle) {
    toggle.addEventListener('change', async () => {
      await act({ action: 'setApprovalRequired', value: toggle.checked });
    });
  }
}

async function call(path, body) {
  const user = getUser();
  if (!user) throw new Error('You are signed out.');
  const idToken = await user.getIdToken();
  const response = await fetch(`${apiEndpoint}/api/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      'Authorization': `Bearer ${idToken}`,
      ...(body ? { 'Content-Type': 'application/json' } : {})
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  let data = null;
  try {
    data = await response.json();
  } catch {
    // not JSON
  }
  if (!response.ok) throw new Error((data && data.error) || 'Something went wrong. Try again.');
  return data || {};
}

/** { enabled, role, approvalRequired, pending } or null if it could not be read. */
export async function fetchAdminState() {
  try {
    return await call('adminState');
  } catch (error) {
    console.warn('Could not read the domain administration state:', error.message);
    return null;
  }
}

/** Show or clear the notice on the setup screen. */
export function showPendingNotice(pending) {
  const notice = document.getElementById('setup-pending-notice');
  if (!notice) return;
  if (pending && pending.email) {
    notice.textContent = `Your request for ${pending.email} is waiting for an administrator of this domain to approve it. You will be able to sign in to the mailbox once they do. To ask for a different address, enter it below.`;
    notice.classList.remove('hidden');
  } else {
    notice.textContent = '';
    notice.classList.add('hidden');
  }
}

function setStatus(message, isError) {
  const status = document.getElementById('users-status');
  if (!status) return;
  status.textContent = message || '';
  status.classList.toggle('users-status-error', !!isError);
}

function button(label, action, uid, extra, className) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = `btn ${className == null ? 'btn-secondary' : className} users-action`;
  b.textContent = label;
  b.dataset.action = action;
  b.dataset.uid = uid;
  if (extra) Object.assign(b.dataset, extra);
  return b;
}

function row(title, detail, buttons) {
  const li = document.createElement('li');
  li.className = 'users-row';
  const text = document.createElement('div');
  text.className = 'users-row-text';
  const strong = document.createElement('strong');
  strong.textContent = title;
  text.appendChild(strong);
  if (detail) {
    const small = document.createElement('span');
    small.className = 'users-row-detail';
    small.textContent = detail;
    text.appendChild(small);
  }
  li.appendChild(text);
  const actions = document.createElement('div');
  actions.className = 'users-row-actions';
  buttons.forEach((b) => actions.appendChild(b));
  li.appendChild(actions);
  return li;
}

const ROLE_LABEL = { superadmin: 'Superadmin', admin: 'Admin', user: 'User' };

function render(data) {
  const you = data.you || {};
  const isSuper = you.role === 'superadmin';

  const toggleWrap = document.getElementById('users-approval-wrap');
  const toggle = document.getElementById('users-approval-toggle');
  if (toggle) {
    toggle.checked = data.approvalRequired !== false;
    toggle.disabled = !isSuper;
  }
  if (toggleWrap) toggleWrap.classList.toggle('hidden', !isSuper);

  const pendingList = document.getElementById('users-pending-list');
  const pendingHeading = document.getElementById('users-pending-heading');
  pendingList.replaceChildren();
  const pending = data.pending || [];
  pendingHeading.textContent = pending.length ? `Waiting for approval (${pending.length})` : 'Waiting for approval';
  if (!pending.length) {
    const li = document.createElement('li');
    li.className = 'users-empty';
    li.textContent = 'Nobody is waiting.';
    pendingList.appendChild(li);
  }
  const rejectAll = document.getElementById('users-reject-all');
  if (rejectAll) rejectAll.classList.toggle('hidden', pending.length < 2);
  pending.forEach((p) => {
    const login = p.loginEmail ? `${p.loginEmail}${p.loginEmailVerified ? '' : ' (sign-in email not verified)'}` : '';
    const who = [p.name, login].filter(Boolean).join(', ');
    pendingList.appendChild(row(p.email || p.username, who ? `Requested by ${who}` : '', [
      button('Approve', 'approve', p.uid, { label: p.email, username: p.username }, ''),
      button('Reject', 'reject', p.uid, { label: p.email }, 'btn-danger')
    ]));
  });

  const userList = document.getElementById('users-list');
  userList.replaceChildren();
  (data.users || []).forEach((u) => {
    const buttons = [];
    const isYou = u.uid === you.uid;
    if (!isYou && u.role !== 'superadmin') {
      if (u.role === 'user') buttons.push(button('Make admin', 'setRole', u.uid, { role: 'admin', label: u.email }));
      if (u.role === 'admin' && isSuper) buttons.push(button('Make user', 'setRole', u.uid, { role: 'user', label: u.email }));
      if (u.role === 'user' || isSuper) buttons.push(button('Delete', 'removeUser', u.uid, { label: u.email }, 'btn-danger'));
    }
    userList.appendChild(row(u.email, `${ROLE_LABEL[u.role] || 'User'}${isYou ? ' (you)' : ''}`, buttons));
  });
}

/** Draw the Users section if the signed-in person may see it; hide it if not. */
export async function refreshUsersPanel() {
  const section = document.getElementById('users-settings-section');
  if (!section) return;
  const state = await fetchAdminState();
  // A failed read says nothing about the role: leave the page as it is.
  if (!state) return;
  const roleRow = document.getElementById('account-role-row');
  const roleValue = document.getElementById('account-role');
  if (roleRow && roleValue) {
    const show = !!(state && state.enabled && state.role);
    roleRow.classList.toggle('hidden', !show);
    roleValue.textContent = show ? ROLE_LABEL[state.role] || '' : '';
  }
  if (state.role !== 'superadmin' && state.role !== 'admin') {
    section.classList.add('hidden');
    return;
  }
  section.classList.remove('hidden');
  try {
    render(await call('adminUsers'));
    setStatus('');
  } catch (error) {
    setStatus(error.message, true);
  }
}

async function act(body) {
  setStatus('Working…');
  try {
    await call('adminAction', body);
  } catch (error) {
    await refreshUsersPanel();
    setStatus(error.message, true);
    return;
  }
  await refreshUsersPanel();
}

async function onClick(event) {
  const b = event.target.closest('.users-action');
  if (!b || b.disabled) return;
  const { action, uid, role, label, username } = b.dataset;
  if (action === 'rejectAll' && !confirm('Reject every request that is waiting?')) return;
  if (action === 'removeUser' && !confirm(`Delete ${label}? The address is freed and no new mail reaches them. Mail already stored is kept.`)) return;
  if (action === 'reject' && !confirm(`Reject the request for ${label}?`)) return;
  b.disabled = true;
  await act({ action, ...(uid ? { uid } : {}), ...(role ? { role } : {}), ...(username ? { username } : {}) });
  if (b.isConnected) b.disabled = false;
}
