import { describe, expect, it, vi, afterEach } from 'vitest'
import type { JSONContent } from '@tiptap/core'
import { translateDocument } from '../portal-translation'
import { railwayGlossary } from '../railway-glossary'

const claude = vi.hoisted(() => {
  const finalMessage = vi.fn()
  return {
    finalMessage,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    stream: vi.fn((_params: any) => ({ finalMessage })),
    options: undefined as unknown,
  }
})
vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    beta = { messages: { stream: claude.stream } }
    constructor(options: unknown) {
      claude.options = options
    }
  },
}))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  claude.finalMessage.mockReset()
  claude.stream.mockClear()
})

describe('public content translation', () => {
  it('selects relevant railway terminology and ledger station names in both directions', () => {
    const terms = railwayGlossary(['綾急の蓮田茶屋道から森嶋線へ直通運転'])
    expect(terms).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ja: '蓮田茶屋道', en: 'Hasuda-Chayamichi' }),
        expect.objectContaining({ ja: '森嶋線', en: 'Morishima Line' }),
        expect.objectContaining({ ja: '直通運転', en: 'through service' }),
      ])
    )
    expect(railwayGlossary(['Hasuda-Chayamichi']).some((t) => t.ja === '蓮田茶屋道')).toBe(true)
    expect(railwayGlossary(['xHasuda-Chayamichix']).some((t) => t.ja === '蓮田茶屋道')).toBe(false)
  })
  it('uses Claude with low effort and refusal fallbacks', async () => {
    vi.stubEnv('TRANSLATION_ANTHROPIC_API_KEY', 'test-key')
    claude.finalMessage.mockResolvedValue({
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: JSON.stringify({ translations: ['こんにちは'] }) }],
    })
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    const result = await translateDocument(
      { type: 'doc', content: [{ type: 'text', text: 'hello' }] },
      undefined,
      'ja'
    )
    expect(result.contentJson.content?.[0].text).toBe('こんにちは')
    expect(claude.options).toEqual(expect.objectContaining({ apiKey: 'test-key', maxRetries: 1 }))
    const params = claude.stream.mock.calls[0][0]
    expect(params.model).toBe('claude-opus-5-5')
    expect(params.output_config.effort).toBe('low')
    expect(params.output_config.format.type).toBe('json_schema')
    expect(params.betas).toEqual(['server-side-fallback-2026-07-01'])
    expect(params.fallbacks).toBe('default')
    expect(JSON.parse(params.messages[0].content)).toEqual(
      expect.objectContaining({ target_language: 'ja', texts: ['hello'] })
    )
    expect(fetcher).not.toHaveBeenCalled()
  })
  it('falls back to LibreTranslate when the Claude API fails', async () => {
    vi.stubEnv('TRANSLATION_ANTHROPIC_API_KEY', 'test-key')
    vi.stubEnv('LIBRETRANSLATE_URL', 'http://libretranslate:5000')
    claude.finalMessage.mockRejectedValue(new Error('rate limited'))
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json([{ code: 'ja' }]))
      .mockResolvedValueOnce(Response.json({ translatedText: 'こんにちは' }))
    vi.stubGlobal('fetch', fetcher)
    const result = await translateDocument(
      { type: 'doc', content: [{ type: 'text', text: 'hello' }] },
      undefined,
      'ja'
    )
    expect(result.contentJson.content?.[0].text).toBe('こんにちは')
    expect(String(fetcher.mock.calls[0][0])).toContain('/languages')
  })
  it('falls back to LibreTranslate when Claude declines or is cut off', async () => {
    vi.stubEnv('TRANSLATION_ANTHROPIC_API_KEY', 'test-key')
    vi.stubEnv('LIBRETRANSLATE_URL', 'http://libretranslate:5000')
    claude.finalMessage.mockResolvedValue({ stop_reason: 'refusal', content: [] })
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json([{ code: 'ja' }]))
      .mockResolvedValueOnce(Response.json({ translatedText: 'こんにちは' }))
    vi.stubGlobal('fetch', fetcher)
    const result = await translateDocument(
      { type: 'doc', content: [{ type: 'text', text: 'hello' }] },
      undefined,
      'ja'
    )
    expect(result.contentJson.content?.[0].text).toBe('こんにちは')
  })
  it('does not call Claude without an API key', async () => {
    vi.stubEnv('LIBRETRANSLATE_URL', 'http://libretranslate:5000')
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json([{ code: 'ja' }]))
      .mockResolvedValueOnce(Response.json({ translatedText: 'こんにちは' }))
    vi.stubGlobal('fetch', fetcher)
    await translateDocument(
      { type: 'doc', content: [{ type: 'text', text: 'hello' }] },
      undefined,
      'ja'
    )
    expect(claude.stream).not.toHaveBeenCalled()
  })
  it('translates Korean while preserving structure, media, code and URLs', async () => {
    const doc: JSONContent = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: '안녕하세요', marks: [{ type: 'bold' }] },
            { type: 'text', text: 'https://example.com' },
            { type: 'text', text: 'someCode()', marks: [{ type: 'code' }] },
            { type: 'mention', attrs: { id: 'user1', label: 'Alex' } },
          ],
        },
        { type: 'codeBlock', content: [{ type: 'text', text: 'const a = 1' }] },
        { type: 'image', attrs: { src: 'https://example.com/a.png' } },
      ],
    }
    const translate = vi.fn(async (items: string[], language: string) => {
      expect(items).toEqual(['제목', '안녕하세요'])
      expect(language).toBe('ja')
      return ['タイトル', 'こんにちは']
    })
    const result = await translateDocument(doc, '제목', 'ja', translate)
    expect(result.title).toBe('タイトル')
    expect(result.contentJson.content?.[0].content?.[0]).toEqual({
      type: 'text',
      text: 'こんにちは',
      marks: [{ type: 'bold' }],
    })
    expect(result.contentJson.content?.[0].content?.slice(1)).toEqual(
      doc.content?.[0].content?.slice(1)
    )
    expect(result.contentJson.content?.slice(1)).toEqual(doc.content?.slice(1))
    expect(doc.content?.[0].content?.[0].text).toBe('안녕하세요')
  })
  it('rejects a malformed model response', async () => {
    await expect(
      translateDocument(
        { type: 'doc', content: [{ type: 'text', text: 'hello' }] },
        undefined,
        'ja',
        async () => []
      )
    ).rejects.toThrow()
  })
  it('checks installed languages and detects each source separately', async () => {
    vi.stubEnv('LIBRETRANSLATE_URL', 'http://libretranslate:5000')
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json([{ code: 'zh-Hant' }]))
      .mockResolvedValueOnce(Response.json({ translatedText: '標題' }))
      .mockResolvedValueOnce(Response.json({ translatedText: '你好' }))
    vi.stubGlobal('fetch', fetcher)
    const result = await translateDocument(
      { type: 'doc', content: [{ type: 'text', text: 'hello' }] },
      '제목',
      'zh-tw'
    )
    expect(result.title).toBe('標題')
    expect(String(fetcher.mock.calls[0][0])).toBe('http://libretranslate:5000/languages')
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({
      q: '제목',
      source: 'auto',
      target: 'zh-Hant',
      format: 'text',
    })
    expect(JSON.parse(fetcher.mock.calls[2][1].body).q).toBe('hello')
  })
  it('rejects non-internal translation URLs', async () => {
    vi.stubEnv('LIBRETRANSLATE_URL', 'http://example.com:5000')
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    await expect(
      translateDocument(
        { type: 'doc', content: [{ type: 'text', text: 'hello' }] },
        undefined,
        'ja'
      )
    ).rejects.toThrow()
    expect(fetcher).not.toHaveBeenCalled()
  })
})
