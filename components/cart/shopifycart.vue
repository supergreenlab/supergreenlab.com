<!--
      Copyright (C) 2019  SuperGreenLab <towelie@supergreenlab.com>
      Author: Constantin Clauzel <constantin.clauzel@gmail.com>

      This program is free software: you can redistribute it and/or modify
      it under the terms of the GNU General Public License as published by
      the Free Software Foundation, either version 3 of the License, or
      (at your option) any later version.

      This program is distributed in the hope that it will be useful,
      but WITHOUT ANY WARRANTY; without even the implied warranty of
      MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
      GNU General Public License for more details.

      You should have received a copy of the GNU General Public License
      along with this program.  If not, see <http://www.gnu.org/licenses/>.
 -->

<template>
  <section v-if='cart.length != 0' :id='$style.container'>
    <div :class='$style.lineItems'>
      <LineItem v-for='lineItem in cart' :key='lineItem.sellingPoint.id' :lineItem='lineItem' :alternative='alternative' />
    </div>
    <div v-if='cart.length != 0 && !hasStickers' :id='$style.stickers'>
      <h3>Support SGL by adding these stickers to your cart 💚</h3>
      <ProductItem location='checkout' :product='stickersProduct' />
    </div>
    <div :id='$style.checkoutbutton'>
      <div v-if='psuDisclaimer' :id='$style.psuDisclaimer'><b>{{ nRequirePSU }} item{{ nRequirePSU > 1 ? 's' : ''}}</b> require a <nuxt-link to='/product/power-supply-24v-6-25a'>PSU</nuxt-link>, <b>you only have {{ nPSUs }} PSUs</b> in your cart, <b>make sure you have enough.</b><br /></div>
      <div :class='$style.notice'>
        Enter your contact details, shipping address and payment in Shopify.<br />
        Shipping costs and the final total are shown at checkout. Usual delivery time: 3–5 business days.
        <p v-if='price.converted'>Prices here are converted to your local currency. The checkout currency may differ.</p>
        <p>International orders, including deliveries to the UK and Australia, may incur customs charges or import taxes on arrival.</p>
      </div>
      <div v-if='error' :class='$style.error' role='alert'>{{ error }}</div>
      <CheckoutButton :cart='cart' v-model='promocode' :promocodePrompt='true' @click='startCheckout' :valid='valid' :loading='loading' />
    </div>
  </section>
  <section v-else :id='$style.emptycontainer'>
    Empty cart
  </section>
</template>

<script>
import Header from '~/components/layout/header.vue'
import Footer from '~/components/layout/footer.vue'
import LineItem from '~/components/cart/lineitem.vue'
import CheckoutButton from '~/components/cart/checkoutbutton.vue'
import ProductItem from '~/components/products/smallproductitem.vue'

import { setHref } from '~/lib/client-side.js'
import { checkoutErrorMessage } from '~/lib/storefront.js'
import { product } from '~/lib/json_db.js'

export default {
  components: {Header, Footer, LineItem, CheckoutButton, ProductItem,},
  props: ['seller', 'alternative',],
  data() {
    return { loading: false, error: '' }
  },
  mounted() {
    window.addEventListener('pageshow', this.resetLoading)
  },
  destroyed() {
    if (this.timeout) clearTimeout(this.timeout)
    window.removeEventListener('pageshow', this.resetLoading)
  },
  methods: {
    resetLoading() {
      if (!this.$store.state.checkout.busySeller) this.loading = false
    },
    trackCheckout(action) {
      // Analytics must never prevent a buyer reaching Shopify.
      try {
        this.$analytics.trackEvent('checkout', action, this.seller.slug)
      } catch (error) {}
    },
    async startCheckout() {
      if (!this.valid || this.loading) return
      this.loading = true
      this.error = ''
      this.trackCheckout('attempt')
      try {
        const url = await this.$store.dispatch('checkout/prepareCheckout', this.seller.id)
        if (!url) {
          this.loading = false
          return
        }
        this.trackCheckout('handoff')
        setHref(url)
      } catch (error) {
        this.error = checkoutErrorMessage(error)
        this.loading = false
        this.trackCheckout('error')
      }
    },
  },
  computed: {
    promocode: {
      get() {
        const { seller } = this.$props
        return this.$store.state.checkout.promocodes[seller.id]
      },
      set(value) {
        const sglSellerIDs = [process.env.sglSellerID, process.env.sgteuSellerID, process.env.sgtusSellerID]
        const { seller } = this.$props
        if (sglSellerIDs.includes(seller.id)) {
          sglSellerIDs.forEach(sglSellerID => this.$store.commit('checkout/setPromocode', { sellerid: sglSellerID, promocode: value }))
        } else {
          this.$store.commit('checkout/setPromocode', { sellerid: seller.id, promocode: value })
        }
        if (this.timeout) clearTimeout(this.timeout)
        this.timeout = setTimeout(() => {
          if (sglSellerIDs.includes(seller.id)) {
            sglSellerIDs.forEach(sglSellerID => this.$store.dispatch('checkout/fetchPromocode', { sellerid: sglSellerID, promocode: value }))
          } else {
            this.$store.dispatch('checkout/fetchPromocode', { sellerid: seller.id, promocode: value })
          }
        }, 400)
      },
    },
    stickersProduct() {
      return product('recA9OzCLgi3JaSIO')
    },
    valid() {
      return this.$store.state.checkout.ready && !this.$store.state.checkout.busySeller && this.cart.length > 0 && this.cart.every(lineItem => lineItem.sellingPoint.canorder && !lineItem.sellingPoint.outofstock)
    },
    price() {
      return this.$store.getters['checkout/lineItemsPrice'](this.cart)
    },
    cart() {
      const { seller } = this.$props
      return this.$store.getters['checkout/cart'].filter(lineItem => lineItem.sellingPoint.Seller[0] === seller.id)
    },
    hasStickers() {
      return this.$store.getters['checkout/cart'].find(lineItem => lineItem.product.id == 'recA9OzCLgi3JaSIO')
    },
    nRequirePSU() {
      const lineItems = this.cart
      return lineItems.reduce((acc, li) => acc + (li.product.needspsu ? li.n : 0), 0)
    },
    nPSUs() {
      const lineItems = this.cart
      return lineItems.reduce((acc, li) => acc + (li.product.type.includes('SGL_PSU') ? li.n : 0), 0)
    },
    psuDisclaimer() {
      let nRequirePSU = this.nRequirePSU
      let nPSUs = this.nPSUs
      return nRequirePSU > nPSUs
    },
  },
}
</script>

<style module lang=stylus>

#container
  display: flex
  width: 100%
  flex-direction: column
  justify-content: stretch
  align-items: stretch

#emptycontainer
  display: flex
  width: 100%
  flex-direction: column
  justify-content: center
  align-items: center
  padding: 20pt 0
  font-size: 1.1em

.lineItems
  display: flex
  flex-direction: column
  margin: 10pt 30pt
  @media only screen and (max-width: 600pt)
    margin: 5pt 5pt

#checkoutbutton
  display: flex
  flex-direction: column
  justify-content: flex-end
  align-self: flex-end

#psuDisclaimer
  max-width: 400px
  margin-bottom: 10px
  color: #454545
  > b
    color: #3bb30b

.notice
  max-width: 500px
  color: #454545
  font-size: 0.9em
  margin-bottom: 10px

.error
  max-width: 500px
  color: #a22222
  margin: 10px 0

#stickers
  color: #454545

</style>
