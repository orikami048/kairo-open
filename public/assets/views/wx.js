import { state, api, toast, assistantNames } from './shared.js'
import { threads } from './threads.js'
import { checks } from './agents.js'

export let weixin

export function initWeixin() {
  weixin = window.createWeixinPanel({
    api, toast, openThread: id => threads.visit(id), isReady: () => !!state.data,
    agents: () => Object.keys(assistantNames).filter(id => checks[id]?.status === 'ok')
      .map(id => ({ id, name: assistantNames[id] })),
  });
}
