// Dependencies: PrintAppClient

if (typeof this.PrintAppShopify === 'undefined') {
    
    this.PrintAppShopify = class {
        static NAME = 'print-app-shopify';
        static VERSION = '0.1';
        static STORAGEKEY = 'print-app-sp';
        static PROJECTSKEY = 'print-app-sp-projects';
        static CARTKEY = 'print-app-sp-cart';
        static ENDPOINTS = {
            baseCdn: 'https://editor.print.app/',
            runCdn: 'https://run.print.app/',
            pdf: 'https://pdf.print.app/',
        };

        static SELECTORS = {
            previews: '.product__media-wrapper,.product-information__media,media-gallery,.image,#product-photo-container,.product-left-column,.main-image,.product-photo-container,.featured,#image-block,.product-single-photos,.product_slider,#product-image,.photos,.product-single__photos,.image__container,.product-gallery',
            cartForm: '[data-type="add-to-cart-form"],[action="/cart/add"],[action="/cart/add.js"],#add-item-form,#add-to-cart-form,[action$="/cart/add"], #AddToCartForm',
            cartDrawer: '#aov-cart-drawer,cart-drawer,cart-drawer-component,#cart-drawer,cart-notification,#CartDrawer,.cart-drawer,#mini-cart,.mini-cart,.minicart,.drawer--cart,#sidebar-cart,.cart-popup,.ajaxcart,#slidecarthq,.upcart-cart-body',
            drawerLineItem: '.cart-items__table-row,.AOV-CartDrawer-Item,[data-line-item-key],[data-cart-item-key],[data-cart-item],.cart-item,.cart__item,.cart-drawer-item,.mini-cart__item,.line-item,.ajaxcart__product',
        };
        model = { };

        constructor(params) {
            if (!params) return console.error(`Parameters required but "undefined" was passed`); 
            this.init(params);
        }
        
        async init(params) {
            this.model = { ...params };
            // Shopify's own page type when present: a collection handle can
            // contain "/products" too (/collections/products-on-sale).
            if (window.__st?.p) this.model.productPage = window.__st.p === 'product';

            if (!this.model.hostname) return console.error('This script needs to be loaded via wire');

            if (this.model.accountPage) return this.doClientAccount();

            // New-customer-accounts stores have no theme-rendered /account, so
            // the account page can never claim this browser's guest saves —
            // but any storefront page can, the moment a logged-in customer
            // touches it. Fire-and-forget, throttled. (Classic accounts also
            // claim in doClientAccount(), which simply finds nothing left.)
            this.maybeClaimGuestProjects();

            if (this.model.cartPage) {
                await this.setCartImages();
                // Where a Print Options configurator lands after adding.
                if (this._cartData?.items) this.forgetProjectsInCart(this._cartData.items);
                // The floating drawer can be opened on the cart page too — keep it in sync.
                if (this._cartData?.items?.some(item => item?.properties?.['_printapp'])) this.armDrawerPreviews();
                return;
            }

            // Floating cart drawers / mini-carts re-render after ajax cart mutations,
            // so the one-shot cart-page replacement never reaches them. Only arm the
            // drawer watcher when this browser is known to hold Print.App projects
            // and a cart exists — product pages (re)arm in mountClient() once the
            // product's designs are confirmed.
            // Two signals qualify: a saved project in localStorage, or the flag set
            // when we last confirmed a customized item in the cart. The flag matters
            // because clearProject() intentionally wipes the saved project right
            // after a successful add — while the customized item is still in the
            // cart and the drawer still needs its preview on every following page.
            const savedProjects = window.PrintAppShopify.getStorage(window.PrintAppShopify.PROJECTSKEY);
            const hasSignal = Object.keys(savedProjects || {}).length
                || window.localStorage.getItem(window.PrintAppShopify.CARTKEY);
            if (hasSignal && /(?:^|;\s*)cart=/.test(document.cookie)) {
                this.armDrawerPreviews();
            }

            this.model.langCode = document.querySelector('html').getAttribute('lang') || 'en';
            let metaLangTag = document.querySelector('[name="language-code"]');
            if (metaLangTag) this.model.langCode = metaLangTag.getAttribute('content') || this.model.langCode;

            await this.getUser();
            window.addEventListener('DOMContentLoaded', () => this.check());
            this.check();
        }

        async check() {
            if (window.printappset) return;
            window.printappset = true;
            const paButtons = `<div id="pa-buttons"><img src="${window.PrintAppShopify.ENDPOINTS.baseCdn}assets/images/loader.svg" style="width:2rem"></div>`;

            const liquidForm = document.getElementById('print-app-shopify-mount');
            if (liquidForm?.dataset?.productId) {
                this.model.productId = liquidForm.dataset.productId;
                this.model.cartForm = this.liquidMountForm(liquidForm)
                    // A page builder may attach its shadow root after we run.
                    || await window.PrintAppShopify.waitFor(() => this.liquidMountForm(liquidForm), 4000);

                if (!this.model.cartForm || !this.model.productId) return;
                liquidForm.insertAdjacentHTML('afterbegin', paButtons);

            } else {
                // A grid (collection, search, a home page featured collection)
                // carries one quick-add form per card. The single-product mount
                // below would take whichever card form happens to be visible
                // first and hang that one product's editor on it — so grids get
                // their own per-card buttons instead.
                if (!this.model.productPage && window.PrintAppShopify.gridProductIds().size > 1) {
                    return this.mountCollection();
                }
                this.model.cartForm = this.findCartForm();
                const productId = this.model.cartForm?.querySelector('input[name="product-id"]')?.value;
                if (productId) this.model.productId = productId;
                if (!this.model.cartForm || !this.model.productId) return;
                this.model.cartForm.insertAdjacentHTML('afterbegin', paButtons);

            }

            // Cross-origin handoff from the customer-account UI extension
            // (hosted accounts can't write this origin's localStorage): a
            // ?pa_project=&pa_action= link seeds the same storage entry the
            // classic account page writes, then mountClient() takes over.
            await this.applyUrlHandoff();

            const paData = await fetch(`${window.PrintAppShopify.ENDPOINTS.runCdn}dom_sp_${this.model.storeId}/${this.model.productId}/sp?lang=${this.model.langCode}`)
                                .then(d => d.json()).catch(console.error);

            if (!paData) {
                document.getElementById('pa-buttons')?.remove();
                return;
            }

            if (!paData.designs?.length && !paData.artwork && !Object.keys(paData.variants || {}).length) {
                const sec = document.getElementById('pa-buttons');
                return sec?.remove?.();
            }
            this.model.designData = paData;
            this.mountClient();
        }

        async mountClient() {
            await window.PrintAppShopify.loadTag(`${window.PrintAppShopify.ENDPOINTS.baseCdn}js/client.js`);

            if (this.model.clientMounted || typeof PrintAppClient !== 'function') return;

            // A design already in the cart is finished: this visit starts a
            // new one instead of resuming it.
            await this.forgetIfInCart();

            let titleTag = document.querySelector('[property="og:title"]');
            if (titleTag) this.model.title = titleTag.getAttribute('content');
            
            let store = window.PrintAppShopify.getStorage(window.PrintAppShopify.STORAGEKEY);
            // Not reopened: out of the storage too, or a re-rendered form
            // would put last visit's design in the cart (restoreFormMounts).
            if (store[this.model.productId] && !window.PrintAppShopify.resumable(store[this.model.productId], this.model.designData?.settings)) {
                delete store[this.model.productId];
                window.localStorage.setItem(window.PrintAppShopify.STORAGEKEY, JSON.stringify(store));
            }
            let currentValue = store[this.model.productId] || {};
            // 'reorder' entries come from the account page and point at an
            // already-ordered project: it is only the SOURCE to duplicate from.
            // Never prefill the cart input with it — the customer must open the
            // editor, which saves a fresh project (and, in replacing this
            // storage entry, clears the action flag).
            const isReorder = currentValue.action === 'reorder';
            if (!this.paInput('_printapp')) {
                this.model.cartForm.insertAdjacentHTML('afterbegin', `
                    <input id="_printapp" name="properties[_printapp]" type="hidden" value="">
                    <input id="_printapp-pdf-download" name="properties[_printapp-pdf-download]" type="hidden" value="">
                `);
                this.setElementValue(isReorder ? '' : currentValue.projectId || '');
                this.setOrderInputs(isReorder ? [] : currentValue.orderData);
            }

            let designList = this.model.designData?.designs || [];
            if (Object.keys(this.model.designData?.variants || {}).length) {
                // Variant map values are variant RECORDS ({id: <variantId>,
                // designs: [...]}) — flat() on records is a no-op, so this
                // used to push the records themselves and the editor read a
                // Shopify variant id as a design id (blank editor on
                // variant-only products). Collect the actual designs
                // (legacy array values pass through) and dedupe by id.
                const seen = new Set(designList.map(d => d?.id));
                const variantDesigns = Object.values(this.model.designData.variants)
                    .map(v => (Array.isArray(v) ? v : v?.designs) || []).flat();
                for (const design of variantDesigns) {
                    if (!design?.id || seen.has(design.id)) continue;
                    seen.add(design.id);
                    designList = designList.concat(design);
                }
            }

            this.model.instance = window.printAppInstance = new PrintAppClient({
                langCode: this.model.langCode,
                product: {
                    id: this.model.productId,
                    // Strip any query string first — arriving via theme search
                    // appends ?_pos=…&_psq=… to pageurl, which otherwise ends
                    // up inside the stored product name.
                    name: window.__st?.pageurl?.split('/').pop().split('?')[0].split('-').join(' '),
                    title: this.model.title,
                    url: window.location.href
                },
                framework: 'sp',
                domainKey: `dom_sp_${this.model.storeId}`,
                storeId: this.model.storeId,
                // The whole env reaches the editor on handshake; a real id makes
                // the editor stamp `author` on saved projects (the key the
                // account page lists by). 'guest' is the WP-established
                // convention for anonymous visitors.
                userId: this.model.userData?.id ? `${this.model.userData.id}` : 'guest',
                designList,
                variants: this.model.designData?.variants,
                artwork: this.model.designData?.artwork,
                settings: this.model.designData?.settings,
                language: this.model.designData?.language,
                // Personalise after checkout: init sends it only when it isn't
                // 'checkout' (printapp-api carts/init); main.js reads it from env.
                personaliseTiming: this.model.designData?.personaliseTiming,
                projectId: currentValue.projectId,
                previews: currentValue.previews,
                // The remembered save's billable facts (gang sheet film length,
                // by-size designs): a reload must price the sheet it shows.
                canvas: isReorder ? undefined : currentValue.canvas,
                items: isReorder ? undefined : currentValue.items,
                mode: isReorder ? 'new-project' : (currentValue.projectId ? 'edit-project' : 'new-project'),
                // Arrived from a collection card's button (?pa_open=1): open
                // the editor as soon as it is ready.
                autoShow: !!this.model.autoShow,
                commandSelector: '#pa-buttons',
                previewsSelector: window.PrintAppShopify.SELECTORS.previews,
            });
            
            this.model.clientMounted = true;
            this.model.instance.on('app:saved', data => this.projectSaved(data));
            this.model.instance.on('app:project:reset', data => this.clearProject(data));
            // Auto add-to-cart asks whether its click landed: the cart-button
            // handler (setAddToCartAction) is already polling /cart.js for it.
            this.model.instance.confirmCartAdd = () => this._confirmingAdd || undefined;

            setTimeout(() => {
                if (currentValue.projectId && !isReorder) this.setAddToCartAction();
            }, 1e3);

            // Keep our mounts alive across theme form re-renders: the light
            // detector always, the body-wide observer only where switched on.
            this.armFormRerenderDetection();
            if (this.model.designData?.settings?.observeFormRerenders) {
                this.observeFormRerenders();
            }

            // This product is customizable — watch for floating-cart re-renders so
            // customized line items keep their project previews.
            if (!this.model.designData?.settings?.disableCartDrawerPreviews) {
                this.armDrawerPreviews();
            }

            window.PrintAppShopify.initCustomModifications();
        }

        /**
         * The cart form the single-product mount attaches to. On a product
         * page, the page's own product wins over any quick-add card form a
         * recommendations or "recently viewed" grid placed earlier in the
         * document; otherwise (and when no form carries the page's product
         * id) the first visible cart form, as before.
         *
         * Dawn-based themes render that product in two forms: the Shop Pay
         * installments banner sits in its own /cart/add form, above the real
         * one and with no add button. Where the banner shows (it depends on
         * the store and the visitor's country) it
         * is a visible form too, and hanging our inputs there left the design
         * out of the cart line (support case, dualdi.com, 2026-12-22). So a
         * form that can add to the cart wins over one that can't.
         */
        findCartForm() {
            const pageProductId = this.model.productPage && window.__st?.rid ? String(window.__st.rid) : '';
            if (pageProductId) {
                const own = Array.from(document.querySelectorAll(window.PrintAppShopify.SELECTORS.cartForm))
                    .filter(form => form.querySelector('input[name="product-id"]')?.value === pageProductId && form.offsetParent);
                const visible = own.filter(form => form.offsetWidth > 0 && form.offsetHeight > 0);
                const form = visible.find(form => window.PrintAppShopify.canAddToCart(form)) || visible[0]
                    || own.find(form => window.PrintAppShopify.canAddToCart(form)) || own[0];
                if (form) return form;
                // No form for this product, but Print Options sells it: some
                // other form on the page (a recommendations quick-add) would
                // hang the editor on the wrong product.
                const holder = this.configuratorForm(pageProductId);
                if (holder) return holder;
            }
            return window.PrintAppShopify.queryPrioritySelector(window.PrintAppShopify.SELECTORS.cartForm, true);
        }

        /**
         * The cart form our Liquid mount (the Print.App Container app block)
         * belongs to: the form around it, else the page's first visible one.
         * Page builders such as Instant render the whole product section into
         * an open shadow root and give app blocks a slot in it, so the block
         * stays in the light DOM while its form is out of reach of closest()
         * and document.querySelector. Last resort: the form inside a shadow
         * root that sells this block's product.
         */
        liquidMountForm(mount) {
            return mount.closest('form')
                || window.PrintAppShopify.queryPrioritySelector(window.PrintAppShopify.SELECTORS.cartForm, true)
                || window.PrintAppShopify.shadowCartForm(mount.dataset.productId);
        }

        /**
         * One of our hidden inputs (_printapp, _printapp-pdf-download). By id
         * in the document, else inside the cart form: a form in a shadow root
         * keeps them where document.getElementById can't see.
         */
        paInput(id) {
            const form = this.model.cartForm;
            // A re-rendered form leaves the old one detached, still holding its inputs.
            return document.getElementById(id) || (form?.isConnected ? form.querySelector(`#${id}`) : null) || null;
        }

        /**
         * A form of our own beside the Print Options configurator.
         *
         * A product template can carry the configurator alone: it owns
         * add-to-cart (at its verified price), so merchants remove the theme's
         * buy buttons to avoid a second button. Without a cart form we never
         * mounted, and the configurator never offered the designer (support
         * case, FolieFabrik, 2026-10-20). Print Options' loader forwards the
         * properties[...] inputs of the product's cart form to the line it
         * adds, so this form only has to exist: it holds our hidden inputs and
         * the #pa-buttons mount, and is never submitted. Not `hidden` — in
         * artwork mode our own buttons are the only route to the editor.
         */
        configuratorForm(productId) {
            const widget = document.querySelector('print-configurator');
            if (!widget || !productId) return null;

            const existing = document.getElementById('printapp-options-form');
            if (existing) return existing;

            const form = document.createElement('form');
            form.id = 'printapp-options-form';
            form.setAttribute('action', '/cart/add');
            form.setAttribute('method', 'post');
            // Enter in one of our inputs must not post a cart add with no variant.
            form.addEventListener('submit', event => event.preventDefault());

            const id = document.createElement('input');
            id.type = 'hidden';
            id.name = 'product-id';
            id.value = productId;
            form.appendChild(id);

            const anchor = widget.closest('.shopify-print-configurator-wrapper') || widget;
            anchor.insertAdjacentElement('afterend', form);
            return form;
        }

        // ------------------------------------------------------------------
        // Collection grids.
        //
        // Every card whose product has Print.App designs gets a button that
        // goes to the product page with ?pa_open=1 (and the card's selected
        // variant), where the full product-page client opens the editor on
        // arrival. Customizing on the product page keeps variant choice,
        // previews, Print Options and the add-to-cart guards exactly as they
        // are; a card has room for none of them.
        //
        // Opt-in per store (settings.collectionButtons). A product's feed is
        // only fetched once its card nears the viewport, a few at a time —
        // feeds run 20-30 KB over the wire for variant-heavy products — and
        // cards the theme adds later (infinite scroll, filtering) are picked
        // up by a debounced observer on the main content.
        // ------------------------------------------------------------------

        mountCollection() {
            if (this._collection) return;
            this._collection = {
                feeds: new Map(),       // productId -> Promise<feed | null>
                queue: [],
                active: 0,
            };

            if (typeof IntersectionObserver === 'function') {
                this._collection.visibility = new IntersectionObserver(entries => {
                    for (const entry of entries) {
                        if (!entry.isIntersecting) continue;
                        this._collection.visibility.unobserve(entry.target);
                        this.resolveCard(entry.target.__paCardForm);
                    }
                }, { rootMargin: '300px 0px' });
            }

            this.scanCollection();

            let timer;
            const rescan = () => {
                clearTimeout(timer);
                timer = setTimeout(() => { try { this.scanCollection(); } catch (e) { console.error(e); } }, 250);
            };
            const root = window.PrintAppShopify.queryPrioritySelector('#MainContent,main,[role="main"]') || document.body;
            this._collection.observer = new MutationObserver(rescan);
            this._collection.observer.observe(root, { childList: true, subtree: true });
        }

        /** Mark new card forms; restore buttons a theme morph dropped. Cheap when nothing changed. */
        scanCollection() {
            if (this._collection.stopped) return;
            const forms = document.querySelectorAll(window.PrintAppShopify.SELECTORS.cartForm);
            for (const form of forms) {
                const productId = form.querySelector('input[name="product-id"]')?.value;
                if (!productId) continue;

                if (form.dataset.paCard === productId) {
                    // Already handled — but a re-render can keep the form and drop
                    // our button, or start rendering a form that was hidden.
                    const hiddenNowShown = form.dataset.paCardHidden && form.getClientRects().length;
                    if (hiddenNowShown || (form.dataset.paCardShown && !form.querySelector('.printapp-card-buttons'))) this.resolveCard(form);
                    continue;
                }
                form.dataset.paCard = productId;
                delete form.dataset.paCardShown;
                delete form.dataset.paCardHidden;

                const card = window.PrintAppShopify.cardRoot(form);
                if (!card) continue;
                card.__paCardForm = form;
                if (this._collection.visibility) this._collection.visibility.observe(card);
                else this.resolveCard(form);
            }
        }

        async resolveCard(form) {
            if (!form?.isConnected) return;
            // A form the theme doesn't render (a sidebar list's hidden copy)
            // could never show a button — don't spend a feed request on it.
            if (!form.getClientRects().length) {
                form.dataset.paCardHidden = '1';
                return;
            }
            delete form.dataset.paCardHidden;
            const productId = form.dataset.paCard;
            const feed = await this.collectionFeed(productId);
            if (!feed || !form.isConnected) return;
            this.injectCardButton(form, productId, feed);
        }

        /** One feed request per product per page, a few in flight at a time. */
        collectionFeed(productId) {
            const state = this._collection;
            if (state.feeds.has(productId)) return state.feeds.get(productId);

            const promise = new Promise(resolve => {
                state.queue.push(async () => {
                    if (state.stopped) return resolve(null);
                    const data = await fetch(`${window.PrintAppShopify.ENDPOINTS.runCdn}dom_sp_${this.model.storeId}/${productId}/sp?lang=${this.model.langCode}`)
                        .then(d => d.json()).catch(() => null);
                    // The switch is the store's: the first feed that carries
                    // settings decides for the whole page, so a store that
                    // hasn't opted in pays for one request, not one per card.
                    if (data?.settings && data.settings.collectionButtons !== true) {
                        this.stopCollection();
                        return resolve(null);
                    }
                    const customizable = !!(data?.designs?.length || data?.artwork || Object.keys(data?.variants || {}).length);
                    resolve(customizable ? data : null);
                });
                this.drainCollectionQueue();
            });
            state.feeds.set(productId, promise);
            return promise;
        }

        stopCollection() {
            const state = this._collection;
            if (state.stopped) return;
            state.stopped = true;
            state.queue.length = 0;
            state.visibility?.disconnect();
            state.observer?.disconnect();
        }

        drainCollectionQueue() {
            const state = this._collection;
            while (state.active < 3 && state.queue.length) {
                const job = state.queue.shift();
                state.active++;
                job().finally(() => {
                    state.active--;
                    this.drainCollectionQueue();
                });
            }
        }

        injectCardButton(form, productId, feed) {
            if (form.querySelector('.printapp-card-buttons')) return;
            const card = window.PrintAppShopify.cardRoot(form);
            const link = card?.querySelector('a[href*="/products/"]');
            if (!link) return;

            const lang = feed.language || {};
            const saved = window.PrintAppShopify.getStorage(window.PrintAppShopify.STORAGEKEY)?.[productId];
            const resuming = window.PrintAppShopify.resumable(saved, feed.settings) && !!saved.projectId && saved.action !== 'reorder';

            const wrap = document.createElement('div');
            wrap.className = 'printapp-card-buttons';
            const button = document.createElement('a');
            button.className = `${feed.settings?.buttonsClass || 'button'} btn btn-primary`;
            button.textContent = resuming ? (lang.resume || 'Resume Design') : (lang.customize || 'Personalise Design');

            // The card's swatches change its variant input after we render, so
            // the target is re-read whenever the button is about to be used.
            const target = () => {
                try {
                    const url = new URL(link.getAttribute('href'), window.location.origin);
                    const variant = form.querySelector('[name="id"]')?.value;
                    if (variant) url.searchParams.set('variant', variant);
                    url.searchParams.set('pa_open', '1');
                    button.href = url.pathname + url.search;
                } catch (e) { console.error(e); }
            };
            target();
            ['pointerdown', 'focus', 'click'].forEach(type => button.addEventListener(type, target));

            wrap.appendChild(button);
            form.insertAdjacentElement('afterbegin', wrap);
            form.dataset.paCardShown = '1';
        }

        /**
         * May a page open on this saved design? A store can turn that off
         * (resumeDesigns): every visit starts a new design, on the settings
         * the store has now. What the customer asked for themselves (Resume or
         * Reorder on the account page, Save for later) always opens.
         */
        static resumable(saved, settings) {
            if (!saved) return false;
            return settings?.resumeDesigns !== false || !!saved.action || saved.saveForLater === true;
        }

        /** Does the form hold an add-to-cart control (a `form` attribute counts)? Our own buttons don't. */
        static canAddToCart(form) {
            return Array.from(form.elements)
                .some(el => (el.name === 'add' || el.type === 'submit') && !el.closest('#pa-buttons'));
        }

        /** Distinct product ids among the page's cart forms. More than one means a grid. */
        static gridProductIds() {
            const ids = new Set();
            document.querySelectorAll(window.PrintAppShopify.SELECTORS.cartForm).forEach(form => {
                const id = form.querySelector('input[name="product-id"]')?.value;
                if (id) ids.add(id);
            });
            return ids;
        }

        /**
         * The card a quick-add form belongs to: the largest ancestor that still
         * holds only this one product and has a link to it. Themes disagree on
         * card markup, but never on a card holding a single product.
         */
        static cardRoot(form) {
            const productId = form.querySelector('input[name="product-id"]')?.value;
            let node = form.parentElement, card = null;
            while (node && node !== document.body) {
                const other = Array.from(node.querySelectorAll('input[name="product-id"]')).some(i => i.value !== productId);
                if (other) break;
                if (node.querySelector('a[href*="/products/"]')) card = node;
                node = node.parentElement;
            }
            return card;
        }

        // ------------------------------------------------------------------
        // Form re-render recovery.
        //
        // Themes and option/variant apps re-render the product form on variant
        // change (Section Rendering fetch, then a morph against the fresh
        // markup), which drops what we injected: #pa-buttons (the Customize
        // button mount) and the hidden properties[_printapp] input that carries
        // the project id into the cart. Losing the input is the worse failure —
        // the button can survive in a Liquid mount while the form beneath it is
        // replaced, and the customer then adds to cart with no project attached.
        // Both are checked, independently, and both restored by restoreFormMounts.
        //
        // Two detectors:
        //
        //  LIGHT — always on, costs nothing at idle. Capture-phase click/change
        //  (capture runs before a theme's stopPropagation; `click` is composed,
        //  so it also reaches swatch buttons inside a shadow-DOM picker) plus
        //  resource timings for section/product fetches — a theme can only
        //  re-render with fresh variant markup after fetching it, whatever its
        //  DOM looks like. Each signal is followed by a few getElementById
        //  checks; the restore runs only when something is actually gone.
        //
        //  HEAVY — opt-in (settings.observeFormRerenders). A body-wide subtree
        //  MutationObserver, for a theme that swaps pre-rendered markup with no
        //  fetch and no event we can see. The browser has to record every DOM
        //  change on the page for it, for the page's lifetime, so it stays a
        //  switch rather than a default.
        // ------------------------------------------------------------------

        /** Both of our injected nodes still in the document? */
        formMountsIntact() {
            return !!document.getElementById('pa-buttons') && !!this.paInput('_printapp');
        }

        /** Re-inject whatever is missing. Returns true when something was restored. */
        restoreFormMounts() {
            if (this.formMountsIntact()) return false;

            // Prefer the liquid mount point if the store uses it; otherwise re-locate
            // a cart form via the same priority selector used at first mount.
            const liquidForm = document.getElementById('print-app-shopify-mount');
            let target, newForm;
            if (liquidForm?.dataset?.productId) {
                newForm = this.liquidMountForm(liquidForm);
                target = liquidForm;
            } else {
                newForm = this.findCartForm();
                target = newForm;
            }
            if (!newForm || !target) return false;

            this.model.cartForm = newForm;

            // The hidden inputs that carry the project id (and order details) into the cart.
            if (!this.paInput('_printapp')) {
                newForm.insertAdjacentHTML('afterbegin', `
                    <input id="_printapp" name="properties[_printapp]" type="hidden" value="">
                    <input id="_printapp-pdf-download" name="properties[_printapp-pdf-download]" type="hidden" value="">
                `);
                const store = window.PrintAppShopify.getStorage(window.PrintAppShopify.STORAGEKEY);
                this.setElementValue(store[this.model.productId]?.projectId || '');
                this.setOrderInputs(store[this.model.productId]?.orderData);
            }

            const instance = this.model.instance;

            // The buttons mount point, and the petite-vue command UI inside it.
            if (!document.getElementById('pa-buttons')) {
                target.insertAdjacentHTML('afterbegin', `<div id="pa-buttons"></div>`);
                if (instance?.createCommandUI) {
                    instance.model.ui.base = document.getElementById('pa-buttons');
                    instance.createCommandUI();
                }
            }

            // Whatever was replaced, the cart button most likely was too.
            if (instance) this.restoreCartButton(true);
            return true;
        }

        /**
         * The theme re-rendered just the add-to-cart block (our mounts can
         * survive that): the client takes the new button, still held while
         * Customization Required waits on a design, and the clear-on-add
         * handler moves onto it. `force` re-attaches even when the button
         * itself stayed.
         */
        restoreCartButton(force) {
            const instance = this.model.instance;
            if (!instance?.rebindCartButton?.() && !force) return false;
            setTimeout(() => {
                const stored = window.PrintAppShopify.getStorage(window.PrintAppShopify.STORAGEKEY)[this.model.productId]?.projectId;
                if (this.model.currentProjectId || stored) this.setAddToCartAction();
            }, 0);
            return true;
        }

        /** The held cart button is gone from the page. */
        cartButtonReplaced() {
            const held = this.model.instance?.model?.ui?.cartButton;
            return !!held && !held.isConnected;
        }

        /** LIGHT detector — see the block comment above. */
        armFormRerenderDetection() {
            if (this._formRerenderArmed) return;
            this._formRerenderArmed = true;

            const check = () => {
                try { if (!this.restoreFormMounts()) this.restoreCartButton(); } catch (e) { console.error(e); }
            };

            // A re-render lands some time after its trigger: the fetch has to
            // resolve and the theme has to morph. Probe at a few points after each
            // signal; a fresh signal resets the ladder. Every probe is two
            // getElementById calls, so a burst of signals costs nothing.
            let timers = [];
            const probe = () => {
                for (const t of timers) clearTimeout(t);
                requestAnimationFrame(check);
                timers = [300, 1200].map(ms => setTimeout(check, ms));
            };

            document.addEventListener('click', probe, true);
            document.addEventListener('change', probe, true);

            if (typeof PerformanceObserver !== 'function') return;

            const isRerenderFetch = (url) => {
                try {
                    const u = new URL(url, location.origin);
                    // Section Rendering API — how Horizon, Dawn and most option
                    // apps fetch the variant's markup.
                    if (u.searchParams.has('section_id') || u.searchParams.has('sections')) return true;
                    // Product JSON / a product page re-fetched with a variant
                    // (locale prefixes are possible: match on the tail).
                    const path = u.pathname.replace(/\/+$/, '');
                    if (/\/products\/[^/]+\.js(on)?$/.test(path)) return true;
                    return /\/products\/[^/]+$/.test(path) && u.searchParams.has('variant');
                } catch { return false; }
            };

            try {
                // Same mechanism as watchCartMutations: the browser records every
                // fetch/XHR here, no patching of globals. Not buffered — requests
                // that finished before mounting have nothing to do with a re-render.
                this._formPerfObserver = new PerformanceObserver(list => {
                    for (const entry of list.getEntries()) {
                        if (entry.initiatorType !== 'fetch' && entry.initiatorType !== 'xmlhttprequest') continue;
                        if (isRerenderFetch(entry.name)) return probe();
                    }
                });
                this._formPerfObserver.observe({ type: 'resource' });
            } catch (e) { console.error(e); }
        }

        /** HEAVY detector — opt-in via settings.observeFormRerenders; see above. */
        observeFormRerenders() {
            if (this._formObserver) return;

            // Debounce so a burst of mutations triggers one restore.
            let scheduled = false;
            const schedule = () => {
                if (scheduled) return;
                scheduled = true;
                requestAnimationFrame(() => {
                    scheduled = false;
                    try { if (!this.restoreFormMounts()) this.restoreCartButton(); } catch (e) { console.error(e); }
                });
            };

            // Watch document.body for structural changes (additions/removals of children)
            this._formObserver = new MutationObserver(() => {
                if (!this.formMountsIntact() || this.cartButtonReplaced()) schedule();
            });
            this._formObserver.observe(document.body, { childList: true, subtree: true });
        }

        clearProject(value) {
            const   { projectId, keepInput } = value || {};
            const   store = window.PrintAppShopify.getStorage(window.PrintAppShopify.STORAGEKEY),
                    projects = window.PrintAppShopify.getStorage(window.PrintAppShopify.PROJECTSKEY);

            delete store[this.model.productId];
            delete projects[projectId || this.model.currentProjectId];
            
            window.localStorage.setItem(window.PrintAppShopify.STORAGEKEY, JSON.stringify(store));
            window.localStorage.setItem(window.PrintAppShopify.PROJECTSKEY, JSON.stringify(projects));
            
            if (!keepInput) {
                this.setElementValue('');
                this.setOrderInputs([]);
            }
            // Filecheck's upload took the line over: a reload would lose it.
            if (window.PrintAppClient?.keepsPage?.(value)) return;
            setTimeout(() => {
                window.location.reload();
            }, 3e3);
        }
        /**
         * Saved projects that are already in the cart are done with: the next
         * visit to their product page must offer a new design, not "Resume"
         * the ordered one and attach its id to a second line.
         *
         * The theme's cart button clears its project once the add is
         * confirmed (setAddToCartAction -> confirmAddThenClear). A Print
         * Options configurator adds through its own button and goes straight
         * to /cart, so nothing ever cleared it (2026-10-23). Checking the cart
         * itself covers every way a line gets there. Account and URL handoffs
         * (`action`: resume / reorder) stay: the customer asked for them.
         * Returns true when something was forgotten.
         */
        forgetProjectsInCart(items) {
            const inCart = new Set((items || []).map(item => item?.properties?.['_printapp']).filter(Boolean));
            if (!inCart.size) return false;

            const   store = window.PrintAppShopify.getStorage(window.PrintAppShopify.STORAGEKEY),
                    projects = window.PrintAppShopify.getStorage(window.PrintAppShopify.PROJECTSKEY);
            let forgotten = false;
            for (const [productId, entry] of Object.entries(store || {})) {
                if (!entry?.projectId || entry.action || !inCart.has(entry.projectId)) continue;
                delete store[productId];
                delete projects[entry.projectId];
                forgotten = true;
            }
            if (!forgotten) return false;

            // Same as confirmAddThenClear: the cart provably holds a
            // customized item, so drawer previews keep arming.
            window.PrintAppShopify.setCartFlag(true);
            window.localStorage.setItem(window.PrintAppShopify.STORAGEKEY, JSON.stringify(store));
            window.localStorage.setItem(window.PrintAppShopify.PROJECTSKEY, JSON.stringify(projects));
            return true;
        }

        /** Product page: one /cart.js read, and only when this product has a saved project. */
        async forgetIfInCart() {
            const entry = window.PrintAppShopify.getStorage(window.PrintAppShopify.STORAGEKEY)?.[this.model.productId];
            if (!entry?.projectId || entry.action) return false;
            const cart = await fetch('/cart.js').then(d => d.json()).catch(() => null);
            return cart?.items ? this.forgetProjectsInCart(cart.items) : false;
        }

        projectSaved(value) {
            const { data } = value;
            this.model.currentProjectId = data.projectId;
            
            const   store = window.PrintAppShopify.getStorage(window.PrintAppShopify.STORAGEKEY),
                    projects = window.PrintAppShopify.getStorage(window.PrintAppShopify.PROJECTSKEY);
                
            
            this.setElementValue(data.projectId);
            this.setOrderInputs(data.orderData);
            store[this.model.productId] = data;
            projects[data.projectId || this.model.currentProjectId] = data;

            window.localStorage.setItem(window.PrintAppShopify.STORAGEKEY, JSON.stringify(store));
            window.localStorage.setItem(window.PrintAppShopify.PROJECTSKEY, JSON.stringify(projects));

            // Save-for-later: nothing goes to the cart. The PROJECTSKEY entry
            // written above is what the account page later claims for guests
            // (the editor saved their project against the 'guest' userId).
            // Guests land on login, not register: every theme's login page
            // links to account creation (the reverse isn't guaranteed), Shopify
            // bounces already-authenticated visitors straight to /account, and
            // new-customer-account stores fold login into their unified flow.
            if (data.saveForLater) {
                // Guests return to THIS product page after login — not the
                // account. On the storefront the claim fires immediately on
                // load (maybeClaimGuestProjects), so the design is attached
                // to their fresh session before they go anywhere else. On
                // hosted-accounts stores the account page can't claim at all,
                // so returning there would show an empty list.
                // /customer_authentication/login is Shopify's unified auth
                // route — it exists on BOTH account systems and, unlike
                // /account/login on hosted-accounts stores, honours return_to
                // back to a storefront path. The customer lands back on this
                // product page with a session, where the claim fires.
                const returnTo = window.location.pathname + window.location.search;
                window.location.href = this.model.userData?.id
                    ? '/account'
                    : `/customer_authentication/login?return_to=${encodeURIComponent(returnTo)}`;
                return;
            }

            this.setAddToCartAction();
        }
        setElementValue(value) {
            const   element = this.paInput('_printapp'),
                    pdfElement = this.paInput('_printapp-pdf-download');

            if (element) element.value = value;
            if (pdfElement) pdfElement.value = value ? `${window.PrintAppShopify.ENDPOINTS.pdf}${value}` : '';
        }
        /**
         * The editor's `orderData` pairs ("Include in order details" objects:
         * text, graphic name, colour name…) as VISIBLE line item properties
         * beside the hidden project id, so they show on the cart, checkout
         * and the order. Replaces the previous set every time; `[]` clears.
         * DOM APIs, not markup: a label with quotes must not break the form.
         */
        setOrderInputs(orderData) {
            const   anchor = this.paInput('_printapp'),
                    form = this.model.cartForm || anchor?.form;
            if (!form && !anchor) return;
            (form || document).querySelectorAll('input[data-pa-order]').forEach(el => el.remove());
            for (const entry of Array.isArray(orderData) ? orderData : []) {
                const name = String(entry?.name || '').trim(), value = String(entry?.value ?? '').trim();
                if (!name || !value) continue;
                const input = document.createElement('input');
                input.type = 'hidden';
                input.name = `properties[${name}]`;
                input.value = value;
                input.dataset.paOrder = '1';
                if (anchor) anchor.insertAdjacentElement('afterend', input);
                else form.insertAdjacentElement('afterbegin', input);
            }
        }
        setAddToCartAction() {
			if (!this.model.instance || (this.model.instance?.model?.env?.settings?.displayMode === 'mini')) return;
            const   paInstance = this.model.instance,
                    cartButton = paInstance?.model?.ui?.cartButton;
            if (!cartButton) return;

            if (this._clearHandler) cartButton.removeEventListener('click', this._clearHandler);
            // A click is only an *attempt*: option apps (required checkboxes etc.)
            // can block the submit after the click fires. Clearing on the click
            // alone wipes the customer's design and reloads the page with nothing
            // added — so confirm the project actually landed in the cart first.
            this._clearHandler = () => this.confirmAddThenClear();
            cartButton.addEventListener('click', this._clearHandler);
	    }

        /**
         * Resolves true once the project is in the cart, false when it never
         * showed up. A second call while polling gets the same promise — the
         * client's auto add-to-cart (confirmCartAdd) waits on the poll the
         * click itself started.
         */
        confirmAddThenClear() {
            const projectId = this.model.currentProjectId
                || this.paInput('_printapp')?.value
                || (window.PrintAppShopify.getStorage(window.PrintAppShopify.STORAGEKEY) || {})[this.model.productId]?.projectId;
            if (!projectId) return Promise.resolve(undefined);
            if (this._confirmingAdd) return this._confirmingAdd;

            const landed = async () => {
                const cart = await fetch('/cart.js').then(d => d.json()).catch(() => null);
                return !!cart?.items?.some(item => item?.properties?.['_printapp'] === projectId);
            };

            this._confirmingAdd = (async () => {
                try {
                    // Poll at ~1.2s / 2.7s / 5.2s after the click; a blocked or failed
                    // add never confirms and the design is left untouched, so the
                    // customer can fix the validation and simply click again.
                    for (const wait of [1200, 1500, 2500]) {
                        await new Promise(resolve => setTimeout(resolve, wait));
                        if (await landed()) {
                            // The cart now provably holds a customized item — remember
                            // that before clearProject wipes the saved project, so
                            // drawer previews keep arming on the following pages.
                            window.PrintAppShopify.setCartFlag(true);
                            this.clearProject({ projectId, keepInput: true });
                            return true;
                        }
                    }
                    return false;
                } finally {
                    this._confirmingAdd = null;
                }
            })();
            return this._confirmingAdd;
        }

        // Classic customer accounts: the app embed loads this script on /account
        // too, so the saved-designs list needs no theme edits. Both requests go
        // through the store's App Proxy (/apps/printapp/*) — Shopify signs them
        // and attaches the logged-in customer id, which is the only identity
        // the backend trusts.
        async doClientAccount() {
            if (!window.__st?.cid) return;

            await this.claimGuestProjects();

            const langCode = document.querySelector('html')?.getAttribute('lang') || 'en';
            const data = await fetch(`/apps/printapp/projects?lang=${encodeURIComponent(langCode)}`)
                            .then(d => d.ok ? d.json() : null)
                            .catch(() => null);
            if (!data?.projects?.length) return;

            this.renderUserProjects(data);
        }

        // Guest saves exist server-side under the 'guest' userId; the only
        // handle this browser has on them is the PROJECTSKEY localStorage map
        // written at save time. Hand those ids to the backend for reassignment
        // to the now-authenticated customer, and consume every id that got a
        // verdict (claimed or unclaimable) so visits don't retry forever —
        // a failed request leaves the map untouched for a retry next visit.
        async claimGuestProjects() {
            const projects = window.PrintAppShopify.getStorage(window.PrintAppShopify.PROJECTSKEY);
            const projectIds = Object.keys(projects || {});
            if (!projectIds.length) return;

            const result = await fetch('/apps/printapp/claim', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ projectIds }),
            }).then(d => d.ok ? d.json() : null).catch(() => null);
            if (!result) return;

            [...(result.claimed || []), ...(result.skipped || [])].forEach(id => delete projects[id]);
            window.localStorage.setItem(window.PrintAppShopify.PROJECTSKEY, JSON.stringify(projects));
        }

        // Throttled claim for ordinary storefront pages. The timestamp is
        // written BEFORE the request so concurrent tabs don't stampede; a
        // successful claim consumes the entries, so the throttle only ever
        // delays retries after a failure.
        async maybeClaimGuestProjects() {
            if (!window.__st?.cid) return;
            const projects = window.PrintAppShopify.getStorage(window.PrintAppShopify.PROJECTSKEY);
            if (!Object.keys(projects || {}).length) return;

            const CLAIMKEY = 'print-app-sp-claimed-at';
            const last = Number(window.localStorage.getItem(CLAIMKEY) || 0);
            if (Date.now() - last < 600e3) return;
            window.localStorage.setItem(CLAIMKEY, `${Date.now()}`);

            await this.claimGuestProjects().catch(console.log);
        }

        // ?pa_project=<id>&pa_action=resume|reorder — written by the
        // customer-account UI extension's buttons. Seeds the per-product
        // storage entry exactly like the classic account page does, then
        // strips the params so refresh/share doesn't re-trigger.
        //
        // ?pa_open=1 — written by a collection card's button (mountCollection):
        // the customer already chose to personalise, so the editor opens on
        // arrival instead of waiting for a second click on this page.
        async applyUrlHandoff() {
            let params;
            try { params = new URLSearchParams(window.location.search); } catch { return; }

            const open = params?.get('pa_open') === '1';
            if (open) this.model.autoShow = true;

            const projectId = params?.get('pa_project');
            const handoff = !!projectId && /^[a-zA-Z0-9_-]+$/.test(projectId);
            if (!handoff && !open) return;

            if (handoff) {
                const action = params?.get('pa_action') === 'reorder' ? 'reorder' : 'resume';
                let entry = { projectId, action };
                // The link carries the id only. The saved-designs list has the
                // rest for the logged-in customer a hosted account always is:
                // previews, order pairs, and a gang sheet's length, without
                // which the resumed sheet priced at the floor.
                if (action === 'resume' && window.__st?.cid) {
                    const data = await fetch(`/apps/printapp/projects?lang=${encodeURIComponent(this.model.langCode || 'en')}`)
                                    .then(d => d.ok ? d.json() : null)
                                    .catch(() => null);
                    const project = (data?.projects || []).find(p => p?.id === projectId);
                    if (project && !project.completed) entry = this.accountEntry(project);
                }
                const store = window.PrintAppShopify.getStorage(window.PrintAppShopify.STORAGEKEY);
                store[this.model.productId] = entry;
                window.localStorage.setItem(window.PrintAppShopify.STORAGEKEY, JSON.stringify(store));
            }

            params?.delete?.('pa_open');
            params?.delete?.('pa_project');
            params?.delete?.('pa_action');
            try {
                // Absolute: a relative path would resolve against any <base href>.
                const url = new URL(window.location.href);
                url.search = params?.toString() || '';
                window.history.replaceState(null, '', url.href);
            } catch (e) { /* sandboxed contexts — cosmetic only */ }
        }

        async renderUserProjects(data) {
            await window.PrintAppShopify.loadTag(`${window.PrintAppShopify.ENDPOINTS.baseCdn}js/petite-vue.js`);
            await window.PrintAppShopify.loadTag(`${window.PrintAppShopify.ENDPOINTS.baseCdn}css/style.css`);
            if (!window.PetiteVue) return;

            this.model.userProjects = data.projects;

            let base = document.getElementById('print-app-user-projects');
            if (!base) {
                const host = window.PrintAppShopify.queryPrioritySelector('#MainContent,main,.main-content,#main') || document.body;
                host.insertAdjacentHTML('beforeend', '<div id="print-app-user-projects"></div>');
                base = document.getElementById('print-app-user-projects');
            }

            const lang = data.language || {};
            base.innerHTML = `
                <div id="print-app-projects" class="printapp-projects" v-scope>
                    <h1 class="printapp-projects-title">{{lang.my_saved_designs || 'My saved designs'}}</h1>
                    <div v-for="project in projects" class="printapp-project">
                        <div class="printapp-project-preview">
                            <img :src="project.pages[0]?.thumbnail" :alt="project.product?.name" />
                        </div>
                        <div class="printapp-project-details">
                            <div class="printapp-project-name">{{project.product?.title || project.product?.name}}</div>
                            <div class="printapp-project-date">{{formatDate(project.modified || project.created)}}</div>
                        </div>
                        <div class="printapp-project-actions">
                            <button @click.prevent.stop="resumeProject" :data-project-id="project.id" class="printapp-project-btn printapp-project-btn-duplicate">
                                <span v-if="!project.completed">{{lang.user_resume_project || 'Resume Design'}}</span>
                                <span v-else>{{lang.user_duplicate_project || 'Duplicate Design for Re-order'}}</span>
                            </button>
                        </div>
                    </div>
                </div>`;

            const vue = window.PetiteVue.reactive({
                lang,
                projects: data.projects,
                resumeProject: this.resumeAccountProject.bind(this),
                formatDate: (timestamp) => {
                    const date = new Date(timestamp);
                    return date.toLocaleString(undefined, {
                        year: 'numeric',
                        month: 'short',
                        day: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit'
                    });
                }
            });
            window.PetiteVue.createApp(vue).mount('#print-app-user-projects');
        }

        // Same-origin handoff: stage the project in the per-product STORAGEKEY
        // entry and bounce to the product page, where mountClient() picks it up.
        // saveForLater projects resume in edit-project mode; ordered ones carry
        // action:'reorder' so the editor duplicates and the original stays
        // untouched (its id is what the merchant's order references).
        resumeAccountProject(event) {
            const   projectId = event?.target?.closest?.('[data-project-id]')?.dataset?.projectId || event?.target?.dataset?.projectId,
                    project = (this.model.userProjects || []).find(p => p.id === projectId);

            if (!project?.product?.id) return;

            const store = window.PrintAppShopify.getStorage(window.PrintAppShopify.STORAGEKEY);
            store[project.product.id] = this.accountEntry(project);
            window.localStorage.setItem(window.PrintAppShopify.STORAGEKEY, JSON.stringify(store));

            if (project.product.url) window.location.href = project.product.url;
        }

        // The per-product storage entry for a project from the saved-designs
        // list — what mountClient() resumes from.
        accountEntry(project) {
            // Ordered projects duplicate (their file is what the merchant
            // prints); everything else — saved-for-later AND unfinished
            // autosaves — resumes, which doubles as design recovery.
            const reorder = !!project.completed;
            const entry = {
                projectId: project.id,
                previews: (project.pages || []).map(page => ({ url: page.preview })),
                orderData: Array.isArray(project.orderData) ? project.orderData : [],
                action: reorder ? 'reorder' : 'resume',
            };
            // The billable facts saved with it (a gang sheet's film length, a
            // by-size order's designs): this device remembers none, and a
            // resume must price the sheet it opens. A re-order starts over.
            if (!reorder && project.pricing?.canvas?.w && project.pricing?.canvas?.h) entry.canvas = project.pricing.canvas;
            if (!reorder && Array.isArray(project.pricing?.items) && project.pricing.items.length) entry.items = project.pricing.items;
            return entry;
        }

        static initCustomModifications() {
            
            // Shoify BSS plugin fix...
            window.bssFixSupportUpdateFormatBody = function (store, requestBody) {
                if (!store || !requestBody?.items?.length) return requestBody;
                const   element = document.getElementById(`_printapp`),
                        pdfElement = document.getElementById(`_printapp-pdf-download`);

                if (element?.value && pdfElement?.value) {
                    const orderProps = {};
                    document.querySelectorAll('input[data-pa-order]').forEach(el => {
                        orderProps[el.name.slice('properties['.length, -1)] = el.value;
                    });
                    requestBody.items[0].properties = {
                        ...requestBody.items[0].properties,
                        _printapp: element.value,
                        _printapp_pdf_download: pdfElement.value,
                        ...orderProps,
                    };

                    // window?.printAppPrintShopifyInstance?.projectSaved?.({ data: { clear: true }})
                }
                return requestBody;
            }
        }
        
        static getStorage(key) {
            let r = window.localStorage.getItem(key);
            if (typeof r === 'string') return window.PrintAppShopify.parse(r);
            return r || {};
        }

        // Remembers whether the cart held a customized item last time we looked,
        // so pages without a saved project (e.g. right after clearProject) still
        // know to arm drawer previews. Self-heals: cleared whenever a fetched
        // cart has no customized items.
        static setCartFlag(hasCustomized) {
            try {
                if (hasCustomized) window.localStorage.setItem(window.PrintAppShopify.CARTKEY, '1');
                else window.localStorage.removeItem(window.PrintAppShopify.CARTKEY);
            } catch (_) {}
        }

        async setCartImages() {
            const data = await fetch('/cart.js')
                        .then(d => d.json()).catch(console.log);
            if (!data?.items) return;
            this._cartData = data;
            const hasCustomized = data.items.some(item => item?.properties?.['_printapp']);
            window.PrintAppShopify.setCartFlag(hasCustomized);
            if (!hasCustomized) return;

            // Identity-matched, non-destructive replacement — the same engine the
            // floating drawer uses. Only when it can't recognize any line-item row
            // does the legacy index-based replacement run, so old themes that
            // depend on it keep working.
            const applied = this.applyPreviewsInRoot(document, data.items);
            if (!applied) this.legacyCartImages(data.items);
        }

        // Legacy /cart replacement: pairs cart items with image containers by index
        // and replaces the container content. Kept as a fallback for themes whose
        // markup the row-based engine can't identify.
        legacyCartImages(items) {
            var imageSelector = '.line-item__image-wrapper > .aspect-ratio, .cart-line-image,.product_image,.cart_image,.product-image,.cpro_item_inner,.cart__image,.cart-image,.cart-item .image,.cart-item__image-container,.cart_page_image,.tt-cart__product_image,.CartItem__ImageWrapper,div.description.cf > a,.product-img, .cart-item-wrapper>.cart-item-block-left .cart-item-image img, .order-summary__body>tr>td>.line-item>.line-item__media-wrapper, .image-wrap>image-element>.image-element, .cart-item__media',
                images = document.querySelectorAll(imageSelector);

            items.forEach((item, index) => {
                if (item?.properties?.['_printapp']) {
                    const projectId = item.properties['_printapp'];
                    if (!/^[a-zA-Z0-9_-]+$/.test(projectId)) return;

                    const url = `${window.PrintAppShopify.ENDPOINTS.runCdn}preview/${encodeURIComponent(projectId)}`;
                    const div = document.createElement('div');
                    const newImg = document.createElement('img');
                    newImg.src = url;
                    newImg.width = 94;
                    newImg.style.cssText = 'margin: 5px; opacity: 1';
                    div.appendChild(newImg);
                    div.appendChild(document.createElement('br'));

                    let img = images[index];
                    if (img) {
                        const target = img.tagName === 'IMG' ? img.parentNode : img;
                        target.textContent = '';
                        target.appendChild(div);
                    }
                }
            });
        }

        // Arm floating-cart preview support: a passive watcher for cart mutations
        // plus an initial apply when a cart already exists. Idempotent; called
        // from mountClient() (designs confirmed) or, gated, from init().
        armDrawerPreviews() {
            if (this._drawerArmed) return;
            this._drawerArmed = true;

            this.watchCartMutations();
            const start = () => {
                this.attachDrawerObservers();
                if (/(?:^|;\s*)cart=/.test(document.cookie)) this.refreshDrawerPreviews();
            };
            if (document.readyState === 'loading') {
                window.addEventListener('DOMContentLoaded', start);
            } else start();
        }

        // Detect ajax cart mutations via PerformanceObserver resource timings —
        // the browser records every fetch/XHR there, so no patching of globals
        // and no risk of colliding with other scripts. Costs nothing until the
        // theme actually talks to the cart API.
        watchCartMutations() {
            if (this._cartPerfObserver || typeof PerformanceObserver !== 'function') return;

            const isCartMutation = (url) => {
                try {
                    const u = new URL(url, location.origin);
                    // Locale prefixes are possible (/en-fr/cart/add.js) — match on the tail.
                    if (/\/cart\/(add|change|update|clear)(\.js)?$/.test(u.pathname.replace(/\/+$/, ''))) return true;
                    // Section Rendering API refresh of a cart section (how Dawn updates its drawer).
                    const sections = u.searchParams.get('sections');
                    return !!(sections && /cart/i.test(sections));
                } catch { return false; }
            };

            try {
                this._cartPerfObserver = new PerformanceObserver(list => {
                    for (const entry of list.getEntries()) {
                        if (entry.initiatorType !== 'fetch' && entry.initiatorType !== 'xmlhttprequest') continue;
                        // responseStatus isn't exposed in every browser; when it is, skip failures.
                        if (entry.responseStatus && (entry.responseStatus < 200 || entry.responseStatus >= 300)) continue;
                        if (isCartMutation(entry.name)) return this.scheduleDrawerRefresh();
                    }
                });
                // buffered:true also catches cart requests that finished before we armed.
                this._cartPerfObserver.observe({ type: 'resource', buffered: true });
            } catch (e) { console.error(e); }
        }

        // Debounce bursts of cart requests into one /cart.js fetch.
        scheduleDrawerRefresh() {
            clearTimeout(this._drawerDebounce);
            this._drawerDebounce = setTimeout(() => this.refreshDrawerPreviews(), 200);
        }

        async refreshDrawerPreviews() {
            if (this.model.designData?.settings?.disableCartDrawerPreviews) return;

            const cart = await fetch('/cart.js').then(d => d.json()).catch(() => null);
            if (cart?.items) {
                this._cartData = cart;
                window.PrintAppShopify.setCartFlag(cart.items.some(item => item?.properties?.['_printapp']));
            }
            if (!cart?.items?.some(item => item?.properties?.['_printapp'])) return;

            // The theme renders the drawer some time after the cart request resolves;
            // bounded retries absorb that latency (the swap is idempotent, so
            // re-running against an already-updated drawer is a no-op).
            if (this._drawerApplyTimers) this._drawerApplyTimers.forEach(clearTimeout);
            const run = () => {
                try {
                    this.applyDrawerPreviews(cart.items);
                    // Drawer roots can be injected late (app embeds) — (re)attach then.
                    this.attachDrawerObservers();
                } catch (e) { console.error(e); }
            };
            run();
            this._drawerApplyTimers = [300, 900, 2000].map(ms => setTimeout(run, ms));
        }

        // Some drawer apps (e.g. AOV) rebuild their line items from a template every
        // time the drawer opens — with no cart request to key off. Observe each
        // drawer ROOT (scoped — never document/body) for structural changes and
        // re-apply from the cached cart. Our swaps only touch img attributes, so
        // childList mutations can't self-trigger.
        attachDrawerObservers() {
            const settings = this.model.designData?.settings || {};
            const drawerSelector = settings.cartDrawerSelector || window.PrintAppShopify.SELECTORS.cartDrawer;

            let roots;
            try { roots = document.querySelectorAll(drawerSelector); } catch (e) { return console.error(e); }

            this._observedDrawerRoots ??= new WeakSet();
            roots.forEach(root => {
                if (this._observedDrawerRoots.has(root)) return;
                this._observedDrawerRoots.add(root);
                new MutationObserver(() => this.applyDrawerFromCache())
                    .observe(root, { childList: true, subtree: true });
            });
        }

        // Debounced re-apply from the last known cart — no network. A circuit
        // breaker backs off if a drawer app keeps fighting the swap.
        applyDrawerFromCache() {
            clearTimeout(this._drawerCacheDebounce);
            this._drawerCacheDebounce = setTimeout(() => {
                if (this.model.designData?.settings?.disableCartDrawerPreviews) return;
                const items = this._cartData?.items;
                if (!items?.some(item => item?.properties?.['_printapp'])) return;

                const now = Date.now();
                if (!this._applyWindowStart || now - this._applyWindowStart > 30e3) {
                    this._applyWindowStart = now;
                    this._applyCount = 0;
                }
                if (++this._applyCount > 20) return;

                try { this.applyDrawerPreviews(items); } catch (e) { console.error(e); }
            }, 150);
        }

        applyDrawerPreviews(items) {
            const settings = this.model.designData?.settings || {};
            const drawerSelector = settings.cartDrawerSelector || window.PrintAppShopify.SELECTORS.cartDrawer;

            let roots;
            try { roots = Array.from(document.querySelectorAll(drawerSelector)); } catch (e) { return console.error(e); }
            // The main cart page uses the same line-item engine — treat it as a root
            // so re-renders (quantity changes etc.) get previews re-applied too.
            if (this.model.cartPage) roots.push(document);

            let applied = 0;
            roots.forEach(root => applied += this.applyPreviewsInRoot(root, items));
            return applied;
        }

        // Apply previews to every recognizable line-item row inside one root.
        // Returns how many customized rows now show their project preview.
        applyPreviewsInRoot(root, items) {
            const settings = this.model.designData?.settings || {};
            const rowSelector = settings.drawerLineItemSelector || window.PrintAppShopify.SELECTORS.drawerLineItem;

            let all;
            try { all = Array.from(root.querySelectorAll(rowSelector)); } catch (e) { console.error(e); return 0; }
            // Keep only outermost matches — the selector list can hit both a row
            // and one of its descendants.
            const rows = all.filter(el => !all.some(other => other !== el && other.contains(el)));
            if (!rows.length) return 0;

            let applied = 0;
            const usedByVariant = {};
            rows.forEach((row, index) => {
                const item = this.resolveDrawerItem(row, index, rows, items, usedByVariant);
                if (!item) {
                    if (!this._drawerMatchWarned && rows.length !== items.length) {
                        this._drawerMatchWarned = true;
                        console.warn('PrintApp: could not match a cart line-item row to a cart item; skipping preview for it');
                    }
                    return;
                }
                if (this.setDrawerPreviewImage(row, item)) applied++;
            });
            return applied;
        }

        // Identify which cart item a drawer row represents: line-item key first,
        // then variant id, then plain index — but index only when the counts line
        // up, so a preview can never land on the wrong product.
        resolveDrawerItem(row, index, rows, items, usedByVariant) {
            const keyEl = row.matches('[data-line-item-key],[data-cart-item-key],[data-key]')
                ? row : row.querySelector('[data-line-item-key],[data-cart-item-key],[data-key]');
            const key = keyEl?.dataset?.lineItemKey || keyEl?.dataset?.cartItemKey || keyEl?.dataset?.key;
            if (key) return items.find(item => item.key === key);

            const changeLink = row.querySelector('a[href*="/cart/change"]');
            if (changeLink) {
                try {
                    const id = new URL(changeLink.getAttribute('href'), location.origin).searchParams.get('id');
                    if (id?.includes(':')) return items.find(item => item.key === id);
                } catch (_) {}
            }

            let variantId;
            const varEl = row.matches('[data-variant-id]') ? row : row.querySelector('[data-variant-id]');
            if (varEl?.dataset?.variantId) variantId = varEl.dataset.variantId;
            if (!variantId) {
                const varLink = row.querySelector('a[href*="variant="]');
                if (varLink) {
                    try {
                        variantId = new URL(varLink.getAttribute('href'), location.origin).searchParams.get('variant');
                    } catch (_) {}
                }
            }
            if (variantId) {
                // Same variant can appear on several lines (different customizations);
                // pair rows and items in document order.
                const matches = items.filter(item => String(item.variant_id) === String(variantId));
                const seen = usedByVariant[variantId] || 0;
                usedByVariant[variantId] = seen + 1;
                return matches[seen];
            }

            if (rows.length === items.length) return items[index];
            return null;
        }

        // Non-destructive swap: keep the theme's own <img> (layout, links, aspect
        // ratio), just point it at the project preview. Idempotent via data attrs.
        setDrawerPreviewImage(row, item) {
            const projectId = item?.properties?.['_printapp'];
            if (!projectId || !/^[a-zA-Z0-9_-]+$/.test(projectId)) return false;

            const img = row.querySelector('img');
            if (!img) return false;

            const url = `${window.PrintAppShopify.ENDPOINTS.runCdn}preview/${encodeURIComponent(projectId)}`;
            // Drawer apps can rewrite src after our swap (hydration/CDN normalization),
            // so "already applied" must check the live src, not just our marker —
            // otherwise the retries skip and the overwrite wins.
            if (img.dataset.paProject === projectId && img.getAttribute('src') === url) return true;

            if (!img.dataset.paOrigSrc) img.dataset.paOrigSrc = img.getAttribute('src') || '';
            img.dataset.paProject = projectId;
            img.onerror = () => {
                // Preview not generated (yet) — fall back to the original image and
                // let a later retry attempt the swap again.
                img.onerror = null;
                delete img.dataset.paProject;
                if (img.dataset.paOrigSrc) img.src = img.dataset.paOrigSrc;
            };
            img.removeAttribute('srcset');
            img.removeAttribute('sizes');
            img.src = url;
            return true;
        }

        static async loadTag(url) {
            if (document.querySelector(`script[src="${url}"]`) || document.querySelector(`link[href="${url}"]`)) return;
            return new Promise((resolve) => {
                var tag;
                if (url.endsWith('.css')) {
                    tag = document.createElement('link');
                    tag.rel = 'stylesheet';
                    if (document.head) document.head.appendChild(tag);
                    tag.href = url;
                } else if (url.endsWith('.js')) {
                    tag = document.createElement('script');
                    if (document.head) document.head.appendChild(tag);
                    tag.src = url;
                }
                tag.onload = resolve;
                tag.onerror = resolve;
            });
        }
        async getUser() {
            // TODO.. get user data details
            this.model.userData = {
                id: window.__st.cid,
            };
        }

        static parse(string) {
            if (!string) return;
            try {
                return JSON.parse(string);
            } catch (e) { console.error(e) }
        }

        static queryPrioritySelector(selectors, visible) {
            const list = (typeof selectors === 'string') ? selectors.split(',') : selectors;
            let firstAvailable = null; // Store the first available element if no visible elements are found
            for (let selector of list) {
                const elements = document.querySelectorAll(selector);
                for (let element of elements) {
                    // Check if the element is in the document flow
                    if (element?.offsetParent) {
                        // If we're not specifically looking for a visible element, return the first one found
                        if (!visible) return element;
        
                        // Check if the element is "visible" by checking its dimensions
                        if (element?.offsetWidth > 0 && element?.offsetHeight > 0) {
                            return element; // Return the first element that is visible
                        }
        
                        // Keep the first encountered element in case no visible elements are found
                        if (!firstAvailable) firstAvailable = element;
                    }
                }
            }
            // Return the first available element if no visible element was found
            return firstAvailable;
        }

        /** Every open shadow root under `root`, nested ones included. */
        static shadowRoots(root = document, found = []) {
            for (const element of root.querySelectorAll('*')) {
                if (!element.shadowRoot) continue;
                found.push(element.shadowRoot);
                window.PrintAppShopify.shadowRoots(element.shadowRoot, found);
            }
            return found;
        }

        /**
         * The cart form selling `productId` inside an open shadow root (a page
         * builder's product section, e.g. Instant), or null. Matched by product
         * id: a builder page can carry other products' quick-add forms too.
         */
        static shadowCartForm(productId) {
            if (!productId) return null;
            for (const root of window.PrintAppShopify.shadowRoots()) {
                const form = Array.from(root.querySelectorAll(window.PrintAppShopify.SELECTORS.cartForm))
                    .find(form => form.querySelector('input[name="product-id"]')?.value === String(productId));
                if (form) return form;
            }
            return null;
        }

        /** Resolves to probe()'s first truthy answer, polled until `timeout` ms, else null. */
        static async waitFor(probe, timeout) {
            for (const end = Date.now() + timeout; Date.now() < end;) {
                await new Promise(resolve => setTimeout(resolve, 250));
                const found = probe();
                if (found) return found;
            }
            return null;
        }
    }
}

(function(global) {
    if (!global.printAppPrintShopifyInstance) {
        const params = {
                productPage: window.location.pathname.includes('/products'),
                cartPage: window.location.pathname.includes('/cart'),
                accountPage: window.location.pathname.includes('/account'),
                hostname: window.location.hostname,
                storeId: window.Shopify.shop,
                productId: window.__st.rid,
            };
        global.printAppPrintShopifyInstance ??= new PrintAppShopify(params);
    }
})(globalThis);