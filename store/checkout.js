/*
 * Copyright (C) 2019  SuperGreenLab <towelie@supergreenlab.com>
 * Author: Constantin Clauzel <constantin.clauzel@gmail.com>
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <http://www.gnu.org/licenses/>.
 */

import Vue from 'vue'
import axios from 'axios'

import { loadFromStorage, saveToStorage } from '~/lib/client-side.js'
import { seller } from '~/lib/json_db.js'

import { products, sellingPoints } from '~/config/products.json'
import { createCart, getCart, validateCart, hasInapplicableDiscount, CheckoutError } from '~/lib/storefront.js'
import { newCartKey, checkoutSnapshot, sameCheckout, removeCheckoutItems } from '~/lib/checkout-session.js'

const STORAGE_ITEM='checkout9'

export const state = () => {
  let defaults = {
    rates: [
        {
              "base": "EUR",
              "rates": {
                      "EUR": 1,
                      "USD": 1.043831,
                      "CAD": 1.346322,
                      "GBP": 0.861515
                    }
            },
      {
            "base": "USD",
            "rates": {
                    "EUR": 0.95801,
                    "USD": 1,
                    "CAD": 1.28979,
                    "GBP": 0.82534
                  }
          },
      {
            "base": "CAD",
            "rates": {
                    "EUR": 0.742764,
                    "USD": 0.77532,
                    "CAD": 1,
                    "GBP": 0.639903
                  }
          },
      {
            "base": "GBP",
            "rates": {
                    "EUR": 1.160746,
                    "USD": 1.211622,
                    "CAD": 1.562738,
                    "GBP": 1
                  }
          }
    ],
    cart: [],
    promocodes: {},
    discounts: {},
    pendingCheckouts: {},
    ready: false,
    busySeller: null,
    storageAvailable: true,
  };
  return defaults
};

const storeState = (state) => {
  try {
    const { cart, promocodes, discounts, rates, pendingCheckouts } = state
    saveToStorage(STORAGE_ITEM, JSON.stringify({ cart, promocodes, discounts, rates, pendingCheckouts }))
    state.storageAvailable = true
  } catch (error) {
    state.storageAvailable = false
  }
}

const readState = () => {
  try {
    const saved = JSON.parse(loadFromStorage(STORAGE_ITEM) || 'null')
    return saved && Array.isArray(saved.cart) ? saved : null
  } catch (error) {
    return null
  }
}

const reconciliations = new WeakMap()
const sellerCart = (context, sellerid) => context.getters.cart.filter(line => line.sellingPoint.Seller[0] === sellerid)
const promoFor = (state, sellerid) => (state.promocodes[sellerid] || '').trim()

let cancel = {}
const CancelToken = axios.CancelToken
export const actions = {
  nuxtClientInit(context) {
    const saved = readState()
    if (saved) {
      const promocodes = Object.assign({}, saved.promocodes)
      context.commit('setState', saved)
      Object.keys(promocodes).forEach(sellerid => context.dispatch('fetchPromocode', {sellerid, promocode: promocodes[sellerid]}))
    }
    context.commit('initialize')
    context.dispatch('loadExchangeRates').catch(() => {})
    context.dispatch('reconcileCheckouts')
  },
  syncStorage(context) {
    const saved = readState()
    if (saved) context.commit('setState', saved)
  },
  reconcileCheckouts(context) {
    if (!context.state.ready || context.state.busySeller) return
    if (reconciliations.has(context.state)) return reconciliations.get(context.state)
    const task = (async () => {
      await context.dispatch('syncStorage')
      await Promise.all(Object.entries(context.state.pendingCheckouts).map(async ([sellerid, reference]) => {
        try {
          const shopify = seller(sellerid)?.params?.shopify
          if (!shopify || shopify.domain !== reference.domain) return
          const cart = await getCart(shopify, reference.id)
          await context.dispatch('syncStorage')
          if (cart === null) context.commit('finishCheckout', { sellerid, id: reference.id })
        } catch (error) {
          // Offline, rejected and malformed responses never remove local items.
        }
      }))
    })().finally(() => reconciliations.delete(context.state))
    reconciliations.set(context.state, task)
    return task
  },
  async prepareCheckout(context, sellerid) {
    if (!context.state.ready || context.state.busySeller) return null
    context.commit('setBusySeller', sellerid)
    try {
      // A focus-triggered reconciliation may already be checking this cart.
      if (reconciliations.has(context.state)) await reconciliations.get(context.state)
      await context.dispatch('syncStorage')
      const shopify = seller(sellerid)?.params?.shopify
      let reference = context.state.pendingCheckouts[sellerid]
      let existing = null
      if (reference && reference.domain === shopify?.domain) {
        existing = await getCart(shopify, reference.id)
        await context.dispatch('syncStorage')
        if (context.state.pendingCheckouts[sellerid]?.id !== reference.id) {
          throw new CheckoutError('Your cart changed in another tab. Please review it and continue again.')
        }
        if (existing === null) {
          context.commit('finishCheckout', { sellerid, id: reference.id })
          throw new CheckoutError('Your previous checkout is no longer available. Your cart has been updated; please review it before continuing.')
        }
      } else if (reference) {
        context.commit('forgetCheckout', { sellerid, id: reference.id })
        reference = null
      }
      const cart = sellerCart(context, sellerid)
      if (!cart.length || cart.some(line => !line.sellingPoint.canorder || line.sellingPoint.outofstock)) {
        throw new CheckoutError('Please remove unavailable products before continuing to checkout.')
      }
      const items = checkoutSnapshot(cart)
      const promocode = promoFor(context.state, sellerid)
      let checkout
      if (existing && sameCheckout(reference, items, promocode)) {
        validateCart(existing, items)
        checkout = hasInapplicableDiscount(existing) ? await createCart(shopify, items) : existing
      } else {
        // Retire the old snapshot before creating a replacement. Even if creation
        // fails, an older checkout must not later clean up this revised order.
        if (reference) context.commit('forgetCheckout', { sellerid, id: reference.id })
        checkout = await createCart(shopify, items, promocode)
      }
      await context.dispatch('syncStorage')
      if (!sameCheckout({ items, promocode }, checkoutSnapshot(sellerCart(context, sellerid)), promoFor(context.state, sellerid))) {
        throw new CheckoutError('Your cart changed while checkout was being prepared. Please review it and continue again.')
      }
      context.commit('rememberCheckout', {
        sellerid,
        reference: { id: checkout.id, domain: shopify.domain, createdAt: reference?.id === checkout.id ? reference.createdAt : Date.now(), items, promocode },
      })
      if (!context.state.storageAvailable) {
        throw new CheckoutError('Please allow browser storage so we can save your cart before opening checkout.')
      }
      return checkout.checkoutUrl
    } finally {
      context.commit('setBusySeller', null)
    }
  },
  async fetchPromocode(context, {sellerid, promocode}) {
    try {
      if (cancel[sellerid]) {
        cancel[sellerid]()
        cancel[sellerid] = null
      }
      const s = seller(sellerid)
      const { data: discount } = await axios.get(`${s.params.shopapi}/discount?code=${promocode}&sellerid=${sellerid}`, {
        cancelToken: new CancelToken((c) => {
          cancel[sellerid] = c
        })
      })
      cancel[sellerid] = null
      context.commit('setPromocode', { sellerid, promocode })
      context.commit('setDiscount', { sellerid, discount: discount, })
    } catch(e) {
      console.log(e)
      context.commit('setDiscount', { sellerid, discount: 0 })
    }
  },
  async loadExchangeRates(context) {
    const { data } = await axios.get('https://shopapi.supergreenlab.com/rates')
    context.commit('setRates', data)
  },
}

export const mutations = {
  setState(state, newState) {
    // Transient UI state must never be restored from another visit or tab.
    for (const key of ['cart', 'promocodes', 'discounts', 'rates']) {
      if (newState[key]) state[key] = newState[key]
    }
    state.cart = state.cart.map(line => ({ ...line, cartKey: line.cartKey || newCartKey() }))
    state.pendingCheckouts = newState.pendingCheckouts || {}
  },
  initialize(state) {
    state.ready = true
    storeState(state)
  },
  setBusySeller(state, sellerid) {
    state.busySeller = sellerid
  },
  rememberCheckout(state, { sellerid, reference }) {
    Vue.set(state.pendingCheckouts, sellerid, reference)
    storeState(state)
  },
  forgetCheckout(state, { sellerid, id }) {
    if (state.pendingCheckouts[sellerid]?.id !== id) return
    Vue.delete(state.pendingCheckouts, sellerid)
    storeState(state)
  },
  finishCheckout(state, { sellerid, id }) {
    const reference = state.pendingCheckouts[sellerid]
    if (!reference || reference.id !== id) return
    state.cart = removeCheckoutItems(state.cart, reference.items)
    Vue.delete(state.pendingCheckouts, sellerid)
    storeState(state)
  },
  addToCart(state, { n, product, sellingPoint }) {
    const i = state.cart.findIndex(i => i.sellingPoint == sellingPoint.id)
    if (n <= 0 && i !== -1) {
      state.cart.splice(i, 1)
    } else if (i == -1 && n > 0) {
      state.cart.push({ n, product: product.id, sellingPoint: sellingPoint.id, checked: false, cartKey: newCartKey() })
    } else if (n > 0) {
      const previous = state.cart[i]
      const cartKey = n < previous.n || previous.product !== product.id ? newCartKey() : previous.cartKey || newCartKey()
      Vue.set(state.cart, i, Object.assign({}, previous, { n, product: product.id, cartKey } ))
    }
    storeState(state)
  },
  setCart(state, lineItems) {
    state.cart = [{ ...lineItems, cartKey: newCartKey() }]
    storeState(state)
  },
  checkLineItem(state, { lineItem: { sellingPoint }, checked=true }) {
    const i = state.cart.findIndex(li => li.sellingPoint == sellingPoint.id)
    Vue.set(state.cart, i, Object.assign({}, state.cart[i], { checked } ))
    storeState(state)
  },
  setPromocode(state, { sellerid, promocode }) {
    state.promocodes[sellerid] = promocode
    delete state.discounts[sellerid]
    storeState(state)
  },
  setDiscount(state, { sellerid, discount }) {
    state.discounts = { ...state.discounts, [sellerid]: discount }
    storeState(state)
  },
  setRates(state, rates) {
    state.rates = rates
    storeState(state)
  },
}

const convertCurrency = (price, currencyFrom, currencyTo, rates) => {
  const rate = rates.find(r => r.base == currencyFrom)
  return price * rate.rates[currencyTo]
}

export const getters = {
  promoDiscount: state => sellerId => {
    const discount = state.discounts[sellerId],
      promocode = state.promocodes[sellerId]
    if (!promocode || !discount) return {promocode: '', discount: 0}
    return {promocode, discount}
  },

  lineItemsPrice: (state, getters, rootState, rootGetters) => (lineItems) => {
    const sglSellerIDs = [process.env.sglSellerID, process.env.sgteuSellerID, process.env.sgtusSellerID]
    const sm = {
      'US$': 'USD',
      '€': 'EUR',
      'CA$': 'CAD',
      '£': 'GBP',
    }
    const region = rootState.eshop.region
    const result = {
      total: 0,
      totalWithoutDiscount: 0,
      discountPercent: 0,
      nItems: 0,

      currency: region.currency,
      strTotal: `${region.currency}0`,
      strTotalWithoutDiscount: `${region.currency}0`,
      
      totals: Object.values(sm).reduce((acc, s) => Object.assign(acc, {[s]: 0}), {}),
      totalsWithoutDiscounts: Object.values(sm).reduce((acc, s) => Object.assign(acc, {[s]: 0}), {}),

      freeShipping: true,
      converted: false,
      canorder: false,
      incTax: false,
      sglOnly: true,
    }
    lineItems.forEach(li => {
      const addVAT = !li.sellingPoint.inctax && region.vat
      var price = li.sellingPoint.price * li.n
      var priceWithoutDiscount = price
      const discount = getters.promoDiscount(li.sellingPoint.Seller).discount
      let discountAmount = 0
      if (li.sellingPoint.offer) {
        discountAmount = price * li.sellingPoint.offer/100
      } else if (discount.type == 'line_item' && !li.sellingPoint.nopromo) {
        discountAmount = price * discount.discount/100
      }

      result.nItems += li.n
      price -= discountAmount
      if (addVAT) {
        price += price * (region.vat/100)
        priceWithoutDiscount += priceWithoutDiscount * (region.vat/100)
      }

      result.totals[sm[li.sellingPoint.currency]] += price
      result.totalsWithoutDiscounts[sm[li.sellingPoint.currency]] += priceWithoutDiscount

      result.canorder = result.canorder || (li.sellingPoint.canorder && !li.sellingPoint.outofstock)
      result.incTax = result.incTax || addVAT
      result.sglOnly = result.sglOnly && sglSellerIDs.includes(li.sellingPoint.Seller[0])
      result.freeShipping = result.freeShipping && li.sellingPoint.freeshipping
    })
    Object.keys(result.totals).forEach(k => {
      result.converted = result.converted || (k != sm[region.currency] && result.totals[k])
      result.total += convertCurrency(result.totals[k], k, sm[region.currency], state.rates)
    })
    Object.keys(result.totalsWithoutDiscounts).forEach(k => {
      result.totalWithoutDiscount += convertCurrency(result.totalsWithoutDiscounts[k], k, sm[region.currency], state.rates)
    })

    result.discountPercent = (result.totalWithoutDiscount - result.total) / result.totalWithoutDiscount * 100

    if (result.currency == '€') {
      result.strTotal = `${result.total.toFixed(2)}${result.currency}`
      result.strTotalWithoutDiscount = `${result.totalWithoutDiscount.toFixed(2)}${result.currency}`
    } else {
      result.strTotal = `${result.currency}${result.total.toFixed(2)}`
      result.strTotalWithoutDiscount = `${result.currency}${result.totalWithoutDiscount.toFixed(2)}`
    }
    return result
  },

  cart: (state, getters, rootState, rootGetters) => state.cart.map(li => {
    return Object.assign({}, li, {
      product: products.find(p => p.id == li.product),
      sellingPoint: sellingPoints.find(sp => sp.id == li.sellingPoint),
    })
  }).filter(li => li.product != null && li.sellingPoint != null)
}
