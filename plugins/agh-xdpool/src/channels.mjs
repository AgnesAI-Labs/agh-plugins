// The 24 sign-in channels the source ships, as a host-side roster plus a
// per-channel login helper. A plugin cannot drive a vendor's QR page itself, so
// this returns the vendor URL and the exact next step; keys go through the
// aggregate tools, never through a tool argument that is echoed back unredacted.
import { channelLoginUrl, loginChannels } from './catalogs.mjs'
import { readAggregate, redactKey, vendorRows } from './aggregate.mjs'
import { string } from './schema.mjs'

const LOGIN_HINT = {
  browser: '在浏览器打开下面的地址，用该厂商账号登录（扫码或手机号均可）；登录完成后按该通道的说明把凭据交给本机流程。',
  apikey: '在该厂商控制台创建 API Key，然后用 xdpool_aggregate_add 把 key 存进本机聚合池。',
  paste: '在该厂商页面完成登录后复制回调/凭据，再用 xdpool_aggregate_add 或对应通道工具粘贴保存。',
  oauth: '在浏览器打开授权页完成 OAuth，回到这里确认账号已加入。',
  device: '在浏览器打开设备授权页，输入工具给出的设备码完成绑定。',
}

function channelLines() {
  const registry = readAggregate()
  const keyed = new Set(Object.keys(registry.store.providers))
  return loginChannels().map((channel) => {
    const bits = [`${channel.name}${channel.org ? ` · ${channel.org}` : ''}`, channel.login]
    if (channel.domain) bits.push(channel.domain)
    if (channel.ownedByPool === true) bits.push('由账号池直接服务')
    else if (keyed.has(channel.id)) bits.push('已存 key')
    return `· ${channel.id} — ${bits.join(' · ')}`
  })
}

export function createChannelTools() {
  const readOnlyMeta = {
    isReadOnly: true,
    isDestructive: false,
    isConcurrencySafe: true,
    isOpenWorld: false,
    replay: 'safe',
    requiresApproval: 'never',
    deferLoading: true,
    discoveryGroup: 'XD Pool',
  }
  return [
    {
      name: 'xdpool_channels',
      description:
        'List the sign-in channels the pool can carry (24 vendors from the source roster) with their login mode, vendor domain and whether an aggregate key is already stored. Local read only.',
      parameters: { [Symbol.for('TypeBox.Kind')]: 'Object', type: 'object', properties: {}, additionalProperties: false },
      meta: readOnlyMeta,
      async execute() {
        try {
          const lines = channelLines()
          return { content: [{ type: 'text', text: `可用登录通道 ${lines.length} 个：\n${lines.join('\n')}` }] }
        } catch (error) {
          return { content: [{ type: 'text', text: `读取登录通道失败：${error?.message ?? String(error)}` }], isError: true }
        }
      },
    },
    {
      name: 'xdpool_channel_login',
      description:
        'Explain how to sign in to one channel by id: the vendor URL to open, the login mode and the next step. Read-only; it opens nothing and spends no request.',
      parameters: {
        [Symbol.for('TypeBox.Kind')]: 'Object',
        type: 'object',
        properties: { channel: string(64, 1) },
        required: ['channel'],
        additionalProperties: false,
      },
      meta: readOnlyMeta,
      async execute(args) {
        try {
          const channel = loginChannels().find((entry) => entry.id === String(args.channel).trim().toLowerCase())
          if (!channel) {
            const ids = loginChannels().map((entry) => entry.id).join('、')
            return { content: [{ type: 'text', text: `找不到通道「${args.channel}」。可用通道：${ids}` }], isError: true }
          }
          const url = channelLoginUrl(channel)
          const lines = [
            `${channel.name}${channel.org ? `（${channel.org}）` : ''} · 登录方式 ${channel.login}`,
            url !== '' ? `地址：${url}` : '该通道没有可公开的登录地址，请用 xdpool_channels 查看说明。',
            LOGIN_HINT[channel.login] ?? '按该厂商页面提示完成登录。',
          ]
          if (channel.note) lines.push(`说明：${channel.note}`)
          if (channel.ownedByPool === true) lines.push('这个通道由本机 WorkBuddy 账号池直接服务，不需要另外存 key。')
          else if (channel.login === 'apikey') lines.push('存 key：xdpool_aggregate_add provider=<id> apiKey=<key>')
          if (channel.credits?.claim) lines.push('该通道有每日领取，领取前先用对应工具确认活动状态。')
          return { content: [{ type: 'text', text: lines.join('\n') }] }
        } catch (error) {
          return { content: [{ type: 'text', text: `读取通道登录说明失败：${error?.message ?? String(error)}` }], isError: true }
        }
      },
    },
  ]
}

export { redactKey, vendorRows }
