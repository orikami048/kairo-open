import { state } from './assets/views/shared.js'
import { threads } from './assets/views/threads.js'
import { initNav } from './assets/views/navigation.js'
import { bindChat } from './assets/views/chat.js'
import { bindSettings } from './assets/views/settings.js'
import { bindMcpSettings } from './assets/views/mcp-settings.js'
import { bindWecomSettings } from './assets/views/wecom-settings.js'
import { bindLicense } from './assets/views/license.js'
import { bindEvents } from './assets/views/events.js'
import { connect, refreshState } from './assets/views/updates.js'

import { initWeixin } from './assets/views/wx.js'

state.threads = threads;
initWeixin();
initNav();
bindChat();
bindSettings();
bindMcpSettings();
bindWecomSettings();
bindLicense();
bindEvents();
connect();
void refreshState();
