import OpenAI from 'openai'
import { shopifyFetch } from '@/lib/shopify'
import { CART_CREATE, CART_LINES_ADD, SEARCH_PRODUCTS } from '@/lib/shopifyQueries'

export const runtime = 'nodejs'

/** ---------- CORS (dev) ---------- */
const ALLOWED_ORIGINS = new Set<string>([
  'http://127.0.0.1:9292',
  'http://localhost:9292',
])

function corsHeaders(origin: string | null) {
  const headers = new Headers()
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    headers.set('Access-Control-Allow-Origin', origin)
    headers.set('Vary', 'Origin')
  }
  headers.set('Access-Control-Allow-Methods', 'POST, OPTIONS')
  headers.set('Access-Control-Allow-Headers', 'Content-Type')
  headers.set('Access-Control-Max-Age', '86400')
  return headers
}

export async function OPTIONS(req: Request) {
  const origin = req.headers.get('origin')
  return new Response(null, { status: 204, headers: corsHeaders(origin) })
}

/** ---------- Types ---------- */
type ChatMessage = { role: 'user' | 'assistant'; content: string }

type AddToCartAction = {
  action: 'add_to_cart'
  apiKey: string
  cartId?: string
  variantId: string
  quantity?: number
}

type ChatAction = {
  action?: undefined
  apiKey: string
  cartId?: string
  messages: ChatMessage[]
  url?: string
}

type ChatRequest = ChatAction | AddToCartAction

type Card = {
  title: string
  handle: string
  image?: string | null
  price?: { amount: string; currencyCode: string }
  variantId?: number | null
  variantLabel?: string
  availableForSale?: boolean
}

type ShopifyMoney = { amount: string; currencyCode: string }
type ShopifyUserError = { message: string }

type ShopifyVariant = {
  id: string
  availableForSale: boolean
  selectedOptions: { name: string; value: string }[]
  price: ShopifyMoney
}

type ShopifyProduct = {
  title: string
  handle: string
  featuredImage?: { url: string | null } | null
  priceRange: { minVariantPrice: ShopifyMoney }
  options: { name: string; values: string[] }[]
  variants: { nodes: ShopifyVariant[] }
}

type SearchProduct = {
  title: string
  handle: string
  image?: string | null
  price: ShopifyMoney
  options: ShopifyProduct['options']
  variants: ShopifyVariant[]
}

function gidToNumericId(gid?: string): number | null {
  if (!gid) return null
  const m = gid.match(/\/(\d+)$|(\d+)/)
  const num = m?.[1] ?? m?.[2]
  return num ? Number(num) : null
}

function assertApiKeyRequired(provided?: string) {
  const expected = process.env.CHAT_API_KEY
  if (!expected) throw new Error('Server misconfigured: CHAT_API_KEY not set')
  if (!provided || provided !== expected) throw new Error('Unauthorized')
}

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY })

/** ---------- Shopify helpers ---------- */
async function createCart(): Promise<{ id: string; checkoutUrl: string }> {
  const data = await shopifyFetch<{ cartCreate: { cart: { id: string; checkoutUrl: string }; userErrors: ShopifyUserError[] } }>(
    CART_CREATE
  )
  const err = data.cartCreate.userErrors?.[0]
  if (err) throw new Error(err.message)
  return data.cartCreate.cart
}

async function addToCart(input: { cartId: string; variantId: string; quantity: number }) {
  const data = await shopifyFetch<{
    cartLinesAdd: { cart: { id: string; checkoutUrl: string }; userErrors: ShopifyUserError[] }
  }>(CART_LINES_ADD, {
    cartId: input.cartId,
    lines: [{ merchandiseId: input.variantId, quantity: input.quantity }],
  })
  const err = data.cartLinesAdd.userErrors?.[0]
  if (err) throw new Error(err.message)
  return data.cartLinesAdd.cart
}

function buildShopifyQuery(input: { text: string; tags?: string[]; productType?: string }) {
  const parts: string[] = []
  parts.push(input.text || '*')
  if (input.productType) parts.push(`product_type:'${input.productType}'`)
  if (input.tags?.length) for (const t of input.tags) parts.push(`tag:'${t}'`)
  return parts.join(' AND ')
}

async function searchProducts(input: {
  text: string
  first?: number
  tags?: string[]
  productType?: string
  priceMax?: number
  requireInStock?: boolean
}) {
  const query = buildShopifyQuery(input)
  const data = await shopifyFetch<{ products: { nodes: ShopifyProduct[] } }>(SEARCH_PRODUCTS, {
    query,
    first: input.first ?? 6,
  })
  let products = data.products.nodes

  const priceMax = input.priceMax
  if (typeof priceMax === 'number') {
    products = products.filter((p) => Number(p.priceRange.minVariantPrice.amount) <= priceMax)
  }

  if (input.requireInStock) {
    products = products.filter((p) => p.variants.nodes.some((v) => v.availableForSale))
  }

  return products.map((p): SearchProduct => ({
    title: p.title,
    handle: p.handle,
    image: p.featuredImage?.url,
    price: p.priceRange.minVariantPrice,
    options: p.options,
    variants: p.variants.nodes.map((v) => ({
      id: v.id,
      availableForSale: v.availableForSale,
      selectedOptions: v.selectedOptions,
      price: v.price,
    })),
  }))
}

function pickDefaultVariant(product: SearchProduct) {
  // Prefer in-stock; otherwise first
  const v = product.variants?.find((x) => x.availableForSale) ?? product.variants?.[0]
  if (!v) return null

  // Build a compact label like "Size M / Color Black"
  const label = (v.selectedOptions || [])
    .map((o) => `${o.name} ${o.value}`)
    .join(' / ')

  return {
    variantId: v.id as string,
    availableForSale: !!v.availableForSale,
    variantLabel: label || undefined,
    // Use variant price if present; fallback to product min price
    price: v.price ?? product.price,
  }
}

function toCards(products: SearchProduct[]): Card[] {
  return (products || []).slice(0, 8).map((p) => {
    const picked = pickDefaultVariant(p)

    return {
      title: p.title,
      handle: p.handle,
      image: p.image,
      price: picked?.price ?? p.price,

      // ✅ Liquid Ajax Cart needs numeric variant IDs
      variantId: picked?.variantId ? gidToNumericId(picked.variantId) : null,

      variantLabel: picked?.variantLabel,
      availableForSale: picked?.availableForSale,
    }
  })
}

function isSearchProductsArgs(
  args: Record<string, unknown>
): args is {
  text: string
  first?: number
  tags?: string[]
  productType?: string
  priceMax?: number
  requireInStock?: boolean
} {
  return typeof args.text === 'string'
}

function isAddToCartArgs(
  args: Record<string, unknown>
): args is { variantId: string; quantity?: number } {
  return typeof args.variantId === 'string'
}

/** ---------- Main handler ---------- */
export async function POST(req: Request) {
  const origin = req.headers.get('origin')
  const headers = corsHeaders(origin)

  try {
    const body = (await req.json()) as ChatRequest
    assertApiKeyRequired(body.apiKey)

    // ---- Direct action: Add to cart (from card button) ----
    if ((body as AddToCartAction).action === 'add_to_cart') {
      const b = body as AddToCartAction

      let cartId = b.cartId
      if (!cartId) cartId = (await createCart()).id

      const qty = Math.max(1, Math.min(10, Number(b.quantity ?? 1)))
      await addToCart({ cartId, variantId: b.variantId, quantity: qty })

      return new Response(
        JSON.stringify({
          cartId,
          message: 'Added to cart.',
          cards: [],
        }),
        { status: 200, headers }
      )
    }

    // ---- Normal chat flow ----
    const b = body as ChatAction
    let cartId = b.cartId
    if (!cartId) cartId = (await createCart()).id

    const system = `
You are a helpful shopping assistant for a clothing store.
Rules:
- Be concise.
- Ask at most one follow-up question at a time (size/color/budget).
- NEVER claim stock unless tool results show availableForSale=true.
- If the user wants recommendations, call search_products.
- If the user asks to add to cart, call add_to_cart with a specific variantId.
Context URL: ${b.url || 'unknown'}
`.trim()

    const tools: OpenAI.Chat.Completions.ChatCompletionTool[] = [
      {
        type: 'function',
        function: {
          name: 'search_products',
          description: 'Search store products by text and optional filters.',
          parameters: {
            type: 'object',
            properties: {
              text: { type: 'string' },
              first: { type: 'number' },
              tags: { type: 'array', items: { type: 'string' } },
              productType: { type: 'string' },
              priceMax: { type: 'number' },
              requireInStock: { type: 'boolean' },
            },
            required: ['text'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'add_to_cart',
          description: 'Add a specific product variant to the Shopify cart.',
          parameters: {
            type: 'object',
            properties: {
              cartId: { type: 'string' },
              variantId: { type: 'string' },
              quantity: { type: 'number' },
            },
            required: ['cartId', 'variantId', 'quantity'],
          },
        },
      },
    ]

    const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
      { role: 'system', content: system },
      ...(b.messages ?? []).map((m) => ({ role: m.role, content: m.content })),
    ]

    // We'll keep the last search results to turn into cards
    let lastCards: Card[] = []

    for (let step = 0; step < 6; step++) {
      const resp = await openai.chat.completions.create({
        model: 'gpt-4.1-mini',
        temperature: 0.4,
        messages,
        tools,
        tool_choice: 'auto',
      })

      const msg = resp.choices?.[0]?.message
      if (!msg) break

      if (msg.tool_calls?.length) {
        messages.push(msg)

        for (const tc of msg.tool_calls) {
          if (tc.type !== 'function') {
            messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content: JSON.stringify({ error: 'Unsupported tool call type.' }),
            })
            continue
          }

          const name = tc.function.name
          const args = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>

          if (name === 'search_products') {
            if (!isSearchProductsArgs(args)) {
              messages.push({
                role: 'tool',
                tool_call_id: tc.id,
                content: JSON.stringify({ error: 'Invalid search_products args.' }),
              })
              continue
            }

            const result = await searchProducts(args)
            lastCards = toCards(result)

            console.log(lastCards)

            messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content: JSON.stringify(result),
            })
          } else if (name === 'add_to_cart') {
            if (!isAddToCartArgs(args)) {
              messages.push({
                role: 'tool',
                tool_call_id: tc.id,
                content: JSON.stringify({ error: 'Invalid add_to_cart args.' }),
              })
              continue
            }

            // Never trust model for cartId; we enforce our server cartId
            const qty = Math.max(1, Math.min(10, Number(args.quantity ?? 1)))
            const result = await addToCart({
              cartId,
              variantId: args.variantId,
              quantity: qty,
            })

            messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content: JSON.stringify(result),
            })
          } else {
            messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content: JSON.stringify({ error: `Unknown tool: ${name}` }),
            })
          }
        }

        continue
      }

      const reply = msg.content?.trim() || "I’m not sure—can you rephrase that?"

      return new Response(
        JSON.stringify({
          cartId,
          message: reply,
          cards: lastCards,
        }),
        { status: 200, headers }
      )
    }

    return new Response(
      JSON.stringify({ cartId, message: 'I got stuck—try again?', cards: [] }),
      { status: 200, headers }
    )
  } catch (err: unknown) {
    const error = err instanceof Error ? err : new Error('Unknown error')
    console.error('CHAT API ERROR:', error.message, error.stack)
    const msg = error.message
    const status = msg === 'Unauthorized' ? 401 : 500

    return new Response(
      JSON.stringify({
        error: msg,
        stack: process.env.NODE_ENV === 'development' ? error.stack : undefined,
      }),
      { status, headers }
    )
  }
}
