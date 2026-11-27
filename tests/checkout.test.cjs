const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const Vue = require('vue')
const Vuex = require('vuex')
Vue.use(Vuex)

// Load the real ES modules and Vuex store without Nuxt's browser bootstrap.
// Only the HTTP/storage boundary and product catalogue are replaced.
const root = path.resolve(__dirname, '..')
const clone = value => JSON.parse(JSON.stringify(value))
const products = [{ id: 'light', name: 'LED panel' }, { id: 'fan', name: 'Fan' }]
const sellers = ['eu', 'us'].map(id => ({ id, params: { shopapi: 'https://example.com', shopify: { domain: `${id}.example.com`, token: 'public-test-token' } } }))
const sellingPoints = [
  { id: 'eu-light', Seller: ['eu'], canorder: true, params: { shopify: { shopifyid: '1' } } },
  { id: 'eu-fan', Seller: ['eu'], canorder: true, params: { shopify: { shopifyid: '2' } } },
  { id: 'us-light', Seller: ['us'], canorder: true, params: { shopify: { shopifyid: '3' } } },
]
const remoteCart = (quantities = [2], id = 'gid://shopify/Cart/test?key=secret', discountCodes = []) => ({
  id, checkoutUrl: 'https://eu.example.com/checkout', discountCodes,
  lines: { nodes: quantities.map((quantity, i) => ({ quantity, merchandise: { id: `gid://shopify/ProductVariant/${i + 1}` } })), pageInfo: { hasNextPage: false } },
})
const created = cart => ({ data: { cartCreate: { cart, userErrors: [], warnings: [] } } })
const deferred = () => {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}

async function setup(saved) {
  let persisted = saved ? JSON.stringify(saved) : null
  let storageFailure = false
  const responses = []
  const requests = []
  const axios = async options => {
    requests.push(options)
    assert.ok(responses.length, 'Unexpected Shopify request')
    const next = responses.shift()
    if (next instanceof Error) throw next
    return { data: typeof next === 'function' ? await next(options) : next }
  }
  axios.CancelToken = function () {}
  axios.get = async () => ({ data: [] })
  const context = vm.createContext({ console, setTimeout, clearTimeout, process: { env: {} } })
  const mocks = {
    vue: { default: Vue }, axios: { default: axios },
    '~/config/products.json': { products, sellingPoints, regions: [] },
    '~/lib/json_db.js': { regionTree: () => [], seller: id => sellers.find(s => s.id === id) },
    '~/lib/client-side.js': {
      loadFromStorage: () => persisted,
      saveToStorage: (key, value) => {
        if (storageFailure) throw new Error('Storage disabled')
        persisted = value
      },
    },
  }
  const modules = new Map()
  const load = name => {
    if (modules.has(name)) return modules.get(name)
    let module
    if (mocks[name]) {
      const values = mocks[name]
      module = new vm.SyntheticModule(Object.keys(values), function () {
        for (const [key, value] of Object.entries(values)) this.setExport(key, value)
      }, { context })
    } else {
      module = new vm.SourceTextModule(fs.readFileSync(path.join(root, name.replace(/^~\//, '')), 'utf8'), { context, identifier: name })
    }
    modules.set(name, module)
    return module
  }
  const module = load('store/checkout.js')
  await module.link(load)
  await module.evaluate()
  const store = new Vuex.Store({ modules: { checkout: { namespaced: true, ...module.namespace } } })
  if (saved) store.commit('checkout/setState', saved)
  store.commit('checkout/initialize')
  const add = (sellingPoint = 'eu-light', n = 2) => store.commit('checkout/addToCart', {
    n, product: products[sellingPoint === 'eu-fan' ? 1 : 0], sellingPoint: sellingPoints.find(sp => sp.id === sellingPoint),
  })
  return {
    store, add, responses, requests,
    state: store.state.checkout,
    prepare: (sellerid = 'eu') => store.dispatch('checkout/prepareCheckout', sellerid),
    reconcile: () => store.dispatch('checkout/reconcileCheckouts'),
    api: modules.get('~/lib/storefront.js').namespace,
    persisted: () => JSON.parse(persisted),
    externalWrite: value => { persisted = JSON.stringify(value) },
    failStorage: () => { storageFailure = true },
  }
}

async function withCheckout() {
  const h = await setup()
  h.add()
  h.responses.push(created(remoteCart()))
  await h.prepare()
  return h
}

test('creates one address-free cart with quantities and discount, saves full ID, keeps local items', async () => {
  const h = await setup()
  h.add()
  h.store.commit('checkout/setPromocode', { sellerid: 'eu', promocode: ' SAVE ' })
  h.responses.push(created(remoteCart([2], undefined, [{ code: 'SAVE', applicable: true }])))
  assert.equal(await h.prepare(), 'https://eu.example.com/checkout')
  assert.equal(h.requests.length, 1)
  assert.match(h.requests[0].url, /\/api\/2026-10\/graphql.json$/)
  assert.deepEqual(clone(h.requests[0].data.variables.input), {
    lines: [{ merchandiseId: 'gid://shopify/ProductVariant/1', quantity: 2 }], discountCodes: ['SAVE'],
  })
  assert.equal(h.persisted().pendingCheckouts.eu.id, 'gid://shopify/Cart/test?key=secret')
  assert.equal(h.state.cart[0].n, 2)
  assert.equal(h.state.busySeller, null)
})

test('unchanged cart resumes the existing checkout using the complete ID', async () => {
  const h = await withCheckout()
  h.responses.push({ data: { cart: remoteCart() } })
  await h.prepare()
  assert.equal(h.requests.length, 2)
  assert.match(h.requests[1].data.query, /query GetCart/)
  assert.equal(h.requests[1].data.variables.id, 'gid://shopify/Cart/test?key=secret')
})

test('return visit restores the saved reference and removes only the submitted quantities', async () => {
  const first = await withCheckout()
  first.add('eu-light', 5)
  first.add('eu-fan', 1)
  first.add('us-light', 3)
  const h = await setup(first.persisted())
  h.responses.push({ data: { cart: null } })
  await h.reconcile()
  assert.deepEqual(h.state.cart.map(line => [line.sellingPoint, line.n]), [['eu-light', 3], ['eu-fan', 1], ['us-light', 3]])
  assert.equal(h.state.pendingCheckouts.eu, undefined)
  assert.equal(h.persisted().cart.length, 3)
})

test('lowering quantity protects the revised item even when later restored to its old quantity', async () => {
  const h = await withCheckout()
  h.add('eu-light', 1)
  h.add('eu-light', 2)
  h.responses.push({ data: { cart: null } })
  await h.reconcile()
  assert.equal(h.state.cart[0].n, 2)
})

test('removing then re-adding the same product protects the new item', async () => {
  const h = await withCheckout()
  h.add('eu-light', 0)
  h.add('eu-light', 2)
  h.responses.push({ data: { cart: null } })
  await h.reconcile()
  assert.equal(h.state.cart[0].n, 2)
})

test('a null cart clears once; repeated reconciliation cannot subtract again', async () => {
  const h = await withCheckout()
  h.responses.push({ data: { cart: null } })
  await h.reconcile()
  assert.equal(h.state.cart.length, 0)
  h.add()
  await h.reconcile()
  assert.equal(h.state.cart[0].n, 2)
  assert.equal(h.requests.length, 2)
})

test('live carts, HTTP failures, GraphQL failures and malformed responses never clear items', async () => {
  const h = await withCheckout()
  for (const response of [
    { data: { cart: remoteCart() } }, new Error('Offline'),
    { data: { cart: null }, errors: [{ message: 'Access denied' }] },
    { data: {} }, {},
  ]) {
    h.responses.push(response)
    await h.reconcile()
    assert.equal(h.state.cart[0].n, 2)
    assert.ok(h.state.pendingCheckouts.eu)
  }
})

test('simultaneous focus and visibility checks share the request', async () => {
  const h = await withCheckout()
  const pending = deferred()
  h.responses.push(() => pending.promise)
  const a = h.reconcile()
  const b = h.reconcile()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.requests.length, 2)
  pending.resolve({ data: { cart: remoteCart() } })
  await Promise.all([a, b])
})

test('a changed cart creates a replacement and an old result cannot clear it', async () => {
  const h = await withCheckout()
  const oldId = h.state.pendingCheckouts.eu.id
  h.add('eu-light', 3)
  h.responses.push({ data: { cart: remoteCart() } }, created(remoteCart([3], 'replacement?key=secret')))
  await h.prepare()
  assert.equal(h.state.pendingCheckouts.eu.id, 'replacement?key=secret')
  h.store.commit('checkout/finishCheckout', { sellerid: 'eu', id: oldId })
  assert.equal(h.state.cart[0].n, 3)
})

test('a changed promo code creates a new cart and passes the new code', async () => {
  const h = await withCheckout()
  h.store.commit('checkout/setPromocode', { sellerid: 'eu', promocode: 'NEW' })
  h.responses.push({ data: { cart: remoteCart() } }, created(remoteCart([2], 'new', [{ code: 'NEW', applicable: true }])))
  await h.prepare()
  assert.deepEqual(clone(h.requests[2].data.variables.input.discountCodes), ['NEW'])
})

test('failed replacement retires the old reference without deleting the revised cart', async () => {
  const h = await withCheckout()
  h.add('eu-light', 3)
  h.responses.push({ data: { cart: remoteCart() } }, new Error('Offline'))
  await assert.rejects(h.prepare(), /connect to checkout/)
  assert.equal(h.state.pendingCheckouts.eu, undefined)
  assert.equal(h.state.cart[0].n, 3)
})

test('missing checkout on a repeat click updates the cart without silently creating another order', async () => {
  const h = await withCheckout()
  h.responses.push({ data: { cart: null } })
  await assert.rejects(h.prepare(), /previous checkout is no longer available/)
  assert.equal(h.state.cart.length, 0)
  assert.equal(h.requests.length, 2)
})

test('repeated clicks cannot create duplicate carts', async () => {
  const h = await setup()
  h.add()
  const pending = deferred()
  h.responses.push(() => pending.promise)
  const first = h.prepare()
  assert.equal(await h.prepare(), null)
  pending.resolve(created(remoteCart()))
  await first
  assert.equal(h.requests.length, 1)
})

test('edits during cart creation stop the handoff and preserve the new contents', async () => {
  const h = await setup()
  h.add()
  const pending = deferred()
  h.responses.push(() => pending.promise)
  const attempt = h.prepare()
  await new Promise(resolve => setImmediate(resolve))
  h.add('eu-light', 4)
  pending.resolve(created(remoteCart()))
  await assert.rejects(attempt, /cart changed/)
  assert.equal(h.state.cart[0].n, 4)
  assert.equal(h.state.pendingCheckouts.eu, undefined)
})

test('cleanup reloads storage to preserve additions made in another tab', async () => {
  const h = await withCheckout()
  const pending = deferred()
  h.responses.push(() => pending.promise)
  const check = h.reconcile()
  await new Promise(resolve => setImmediate(resolve))
  const stored = h.persisted()
  stored.cart[0].n = 5
  h.externalWrite(stored)
  pending.resolve({ data: { cart: null } })
  await check
  assert.equal(h.state.cart[0].n, 3)
})

test('a checkout waits for existing background cleanup before constructing a new snapshot', async () => {
  const h = await withCheckout()
  const pending = deferred()
  h.responses.push(() => pending.promise)
  const check = h.reconcile()
  const attempt = h.prepare()
  pending.resolve({ data: { cart: null } })
  await check
  await assert.rejects(attempt, /unavailable products/)
  assert.equal(h.requests.length, 2)
  assert.equal(h.state.cart.length, 0)
})

test('cart creation failures retain the cart and give useful messages', async () => {
  for (const [response, message] of [
    [new Error('Offline'), /connect to checkout/],
    [{ errors: [{ message: 'Unknown field' }] }, /Shopify could not prepare/],
    [{ data: { cartCreate: { cart: null, userErrors: [{ field: ['input', 'lines', '0', 'quantity'], message: 'Not enough stock' }] } } }, /LED panel: Not enough stock/],
    [created(null), /complete checkout/],
    [{ data: { cartCreate: { cart: remoteCart(), warnings: [{ message: 'Product unavailable' }], userErrors: [] } } }, /Product unavailable/],
    [created(remoteCart([1])), /LED panel/],
  ]) {
    const h = await setup()
    h.add()
    h.responses.push(response)
    await assert.rejects(h.prepare(), message)
    assert.equal(h.state.cart[0].n, 2)
    assert.equal(h.state.pendingCheckouts.eu, undefined)
    assert.equal(h.state.busySeller, null)
  }
})

test('inapplicable discount falls back to checkout without the code and resumes that cart', async () => {
  const h = await setup()
  h.add()
  h.store.commit('checkout/setPromocode', { sellerid: 'eu', promocode: 'SAVE' })
  const fallback = remoteCart([2], 'without-discount?key=secret')
  h.responses.push(created(remoteCart([2], undefined, [{ code: 'SAVE', applicable: false }])), created(fallback))
  assert.equal(await h.prepare(), fallback.checkoutUrl)
  assert.deepEqual(clone(h.requests[1].data.variables.input.discountCodes), [])
  assert.equal(h.state.pendingCheckouts.eu.id, fallback.id)
  assert.equal(h.state.cart[0].n, 2)
  h.responses.push({ data: { cart: fallback } })
  assert.equal(await h.prepare(), fallback.checkoutUrl)
  assert.equal(h.requests.length, 3)
  assert.match(h.requests[2].data.query, /query GetCart/)
})

test('discount-only errors and warnings retry once without the code', async () => {
  for (const result of [
    { cart: null, userErrors: [{ field: ['input', 'discountCodes', '0'], message: 'Invalid code' }] },
    { cart: remoteCart(), userErrors: [], warnings: [{ code: 'DISCOUNT_NO_ENTITLED_SHIPPING_LINES', message: 'Not applicable yet' }] },
  ]) {
    const h = await setup()
    h.add()
    h.store.commit('checkout/setPromocode', { sellerid: 'eu', promocode: 'SAVE' })
    h.responses.push({ data: { cartCreate: result } }, created(remoteCart()))
    assert.equal(await h.prepare(), remoteCart().checkoutUrl)
    assert.equal(h.requests.length, 2)
    assert.deepEqual(clone(h.requests[1].data.variables.input.discountCodes), [])
  }
})

test('discount rejected on resume is removed by handing off a new code-free cart', async () => {
  const h = await setup()
  h.add()
  h.store.commit('checkout/setPromocode', { sellerid: 'eu', promocode: 'SAVE' })
  h.responses.push(created(remoteCart([2], undefined, [{ code: 'SAVE', applicable: true }])))
  await h.prepare()
  const fallback = remoteCart([2], 'replacement-without-discount')
  h.responses.push({ data: { cart: remoteCart([2], undefined, [{ code: 'SAVE', applicable: false }]) } }, created(fallback))
  assert.equal(await h.prepare(), fallback.checkoutUrl)
  assert.deepEqual(clone(h.requests[2].data.variables.input.discountCodes), [])
  assert.equal(h.state.pendingCheckouts.eu.id, fallback.id)
})

test('discount fallback does not bypass product errors or stock warnings', async () => {
  for (const result of [
    { cart: null, userErrors: [
      { field: ['input', 'discountCodes'], message: 'Invalid code' },
      { field: ['input', 'lines', '0', 'quantity'], message: 'Not enough stock' },
    ] },
    { cart: remoteCart(), userErrors: [], warnings: [
      { code: 'DISCOUNT_NOT_FOUND', message: 'Invalid code' },
      { code: 'MERCHANDISE_OUT_OF_STOCK', message: 'Not enough stock' },
    ] },
  ]) {
    const h = await setup()
    h.add()
    h.store.commit('checkout/setPromocode', { sellerid: 'eu', promocode: 'SAVE' })
    h.responses.push({ data: { cartCreate: result } })
    await assert.rejects(h.prepare(), /Not enough stock/)
    assert.equal(h.requests.length, 1)
    assert.equal(h.state.cart[0].n, 2)
  }
})

test('connection failure during discount fallback keeps the cart and allows retry', async () => {
  const h = await setup()
  h.add()
  h.store.commit('checkout/setPromocode', { sellerid: 'eu', promocode: 'SAVE' })
  h.responses.push(created(remoteCart([2], undefined, [{ code: 'SAVE', applicable: false }])), new Error('Offline'))
  await assert.rejects(h.prepare(), /connect to checkout/)
  assert.equal(h.state.cart[0].n, 2)
  assert.equal(h.state.busySeller, null)
  assert.equal(h.state.pendingCheckouts.eu, undefined)
})

test('unexpected remote items and incomplete pagination cannot silently change the order', async () => {
  for (const cart of [remoteCart([2, 1]), { ...remoteCart(), lines: { ...remoteCart().lines, pageInfo: { hasNextPage: true } } }]) {
    const h = await setup()
    h.add()
    h.responses.push(created(cart))
    await assert.rejects(h.prepare(), /changed the available products or quantities/)
  }
})

test('storage failures stop the redirect and preserve the in-memory cart', async () => {
  const h = await setup()
  h.add()
  h.failStorage()
  h.responses.push(created(remoteCart()))
  await assert.rejects(h.prepare(), /allow browser storage/)
  assert.equal(h.state.cart[0].n, 2)
})

test('old local carts gain item identities without losing quantities or promo codes', async () => {
  const h = await setup({ cart: [{ sellingPoint: 'eu-light', product: 'light', n: 2 }], promocodes: { eu: 'SAVE' } })
  assert.ok(h.state.cart[0].cartKey)
  assert.equal(h.state.cart[0].n, 2)
  assert.equal(h.state.promocodes.eu, 'SAVE')
  assert.equal(h.persisted().cart[0].cartKey, h.state.cart[0].cartKey)
})

test('multiple stores reconcile independently when one Shopify request fails', async () => {
  const h = await withCheckout()
  h.add('us-light', 1)
  const us = remoteCart([1], 'us-cart?key=secret')
  us.lines.nodes[0].merchandise.id = 'gid://shopify/ProductVariant/3'
  h.responses.push(created(us))
  await h.prepare('us')
  h.responses.push({ data: { cart: null } }, new Error('Offline'))
  await h.reconcile()
  assert.deepEqual(h.state.cart.map(line => line.sellingPoint), ['us-light'])
  assert.equal(h.state.pendingCheckouts.eu, undefined)
  assert.equal(h.state.pendingCheckouts.us.id, 'us-cart?key=secret')
})

test('checkout templates compile and legacy routes no longer render an address form', () => {
  const compiler = require('vue-template-compiler')
  for (const file of ['components/cart/shopifycart.vue', 'components/cart/checkoutbutton.vue', 'pages/checkout/_seller.vue']) {
    const source = fs.readFileSync(path.join(root, file), 'utf8')
    const parsed = compiler.parseComponent(source)
    assert.deepEqual(compiler.compile(parsed.template.content).errors, [], file)
    assert.doesNotMatch(parsed.template.content, /<Shipping|shipping address.*<input/i)
  }
})
