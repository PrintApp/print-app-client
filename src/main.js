
(function(global) {
	
    if (!global.PrintAppClient) {
	
		global.PrintAppClient = class {
			static NAME = 'print-app-client';
			/** An app:project:reset that must not reload the page (Filecheck's
			 *  upload took the line over: reloading would lose the upload). */
			static keepsPage = event => event?.keepPage === true || event?.data?.keepPage === true;
			static EDITOR_NAME = 'print-app-editor';
			static VERSION = '1.0';
			static ENDPOINTS = {
				cdnBase: 'https://editor.print.app/',
				runBase: 'https://run.print.app/',
				frameDomain: 'https://editor.print.app',
			};

			/** Add to cart waits for the adapters' save work: past this the note says it is still saving. */
			static ADD_TO_CART_WAIT_MS = 15000;
			/** ...and past this the button is released. A phone on a weak connection
			 *  (an in-app browser on mobile data) can take far longer than 15 s to
			 *  post a design to the store; releasing at 15 s let the customer press
			 *  Add to cart, the page that press loads cancelled the post, and the
			 *  line went in without the design (Pomelo Création, order #72778). */
			static ADD_TO_CART_GIVE_UP_MS = 90000;

			/** Boot watchdog: how long each handshake step may stay silent before the console says so. */
			static BOOT_WARN_MS = 10000;

			static SELECTORS = {
				mini: '#main > div.row > div:nth-child(1),.single-product-thumbnail,#content > div > div.col-sm-8 > ul.thumbnails,.main > .left',
				cartButton: '.single_add_to_cart_button,.kad_add_to_cart,.addtocart,#add-to-cart,.add_to_cart,#add,#AddToCart,#product-add-to-cart,#add_to_cart,#button-cart,#AddToCart-product-template,.product-details-wrapper .add-to-cart,.btn-addtocart,.ProductForm__AddToCart,.add_to_cart_product_page,#addToCart,[name="add"],[data-button-action="add-to-cart"],[data-action="add-to-cart"]',
				variation: '.product-variant-id',
			};
			handlers = { };
			
			model = {
				ui: { commands: { } },
				env: {},
				state: {
					shown: false,
					closed: false,
					saved: false,
				},
				act: {
					pipe: {}
				},
				session: {},
				lang: {},
				handlers : {},
				langCode: 'en',
				designs: new Map(),
				projects: new Map(),
				isMobile: window.innerWidth < 1024,
				//	How far the editor frame got (getBootStatus). Counts and
				//	timings only, never keys, settings or message payloads.
				boot: {
					t0: Date.now(),
					settings: 'pending',
					frame: { inserted: false, src: '', referrerPolicy: '' },
					loads: 0,
					announces: 0,
					configsSent: 0,
					validations: 0,
					validation: null,
					validationReason: null,
					readies: 0,
					stalled: null,
					elapsed: {},
				},
			};

			constructor(params) {
				//	A listener, never the window.onmessage slot: that slot is single-
				//	assignment, and any other script that sets it (PitchPrint does, on
				//	every product page) silently replaced ours — the editor's handshake
				//	was lost, the frame opened invisible and saves went nowhere, all
				//	depending on load order. (Merchant report, 2026-09-17.) Kept as a
				//	bound reference so destroyApp can take it off again.
				this.onMessage = this.handleMsg.bind(this);
				window.addEventListener('message', this.onMessage);
				
				if (!params) return console.error('Parameters required but undefined was passed'); 
				this.init(params);
			}
			
			async init(params) {
				if (params.previews) {
					if (typeof params.previews === 'string') params.previews = JSON.parse(params.previews);
					this.model.session.previews = params.previews;
				}
				//	The billable facts of the remembered save (a gang sheet's film
				//	width x length, a by-size order's designs): the Print Options
				//	bridge prices a reloaded page from them until the editor saves
				//	again - without them a resumed sheet priced at the floor.
				for (const key of ['canvas', 'items']) {
					let value = params[key];
					if (typeof value === 'string') {
						try { value = JSON.parse(value); } catch (e) { value = null; }
					}
					if (value) this.model.session[key] = value;
				}
				this.model.env = {
					isAdmin: false,
					customValues: {},
					parentWidth: window.innerWidth,
					parentHeight: window.innerHeight,
					mode: params.artworkId ? 'artwork' : 'new-project',
					...params,
				};

				this.initCook()

				if (!this.model.env.settings) {
					const 	designId = this.model.env.designId || this.model.env.designList?.[0]?.id,
							domainKey = this.model.env.domainKey;

					//	A fetch that cannot reach run.print.app (DNS, a filter)
					//	used to throw here and take the whole client with it: no
					//	frame, no event, nothing in the console. The editor gets
					//	its settings again when it validates, so carry on with
					//	the defaults and say so.
					let settings = 'unavailable';
					try {
						const response = await window.fetch(`${global.PrintAppClient.ENDPOINTS.runBase}${domainKey}/*/?designId=${designId}&required=settings&lang=${this.model.env?.langCode || this.model.langCode}`);
						if (response.ok) {
							const data = await response.json();
							({ settings: this.model.env.settings, language: this.model.env.language } = data || {});
							settings = 'loaded';
						}
					} catch (e) {
						console.warn(`[Print.App] Could not load the store settings from ${global.PrintAppClient.ENDPOINTS.runBase} (${e?.message || e}); continuing with defaults.`);
					}
					this.bootStep('settings', { settings });
				} else {
					this.bootStep('settings', { settings: 'passed' });
				}
				this.model.env.settings ??= {};
				//	A page that boots with a project id (the store remembered
				//	the customer's saved design) IS an edit session: the
				//	buttons read Resume, and the Print Options bridge hands
				//	the widget the saved design instead of an empty slot.
				if (this.model.env.projectId && !this.model.session?.projectId) {
					this.model.session = { ...(this.model.session || {}), projectId: this.model.env.projectId };
					this.model.state.mode = 'edit-project';
				}
				this.model.env.language ??= {};

				if (params.settingsOverride)
					this.model.env.settings = { ...this.model.env.settings, ...params.settingsOverride };

				// this is needed should in case where the customer comes in with a pre-existing variation url and the app is auto-shown
				// we will always pass the current variation value on app show for situations where customer clicks button to launch editor.. which is most cases
				if (Object.keys(this.model.env.variants || {}).length &&
						typeof global.PrintAppClient.getSelectedVariant(this.model.env.settings?.customVariantSelector) !== 'undefined') {
							this.model.env.variant = global.PrintAppClient.getSelectedVariant(this.model.env.settings?.customVariantSelector);
				}
				
				this.model.state.mode = params.mode || 'new-project';
				if (this.model.env.noInstance) this.managePage();
				else if (this.model.env.renderUserProjects) this.renderUserProjects();
				else if (this.personaliseTiming() === 'after_order') this.renderAfterOrder();
				else this.createUi();

				//	Product pages that also run Print Options: bind to the widget
				//	instead of the theme's markup. Resolves to nothing elsewhere.
				this.options = new global.PrintAppClient.OptionsBridge(this);
				this.options.start();
			}
			
			renderUserProjects() {}		// to be overridden in wordpress.js

			/**
			 * Personalise after checkout (printapp-api orderpersonalise.mjs): when this
			 * product is personalised. 'checkout' (before add to cart, every store's
			 * behaviour before this existed), 'either' (now, or after checkout on the
			 * store's order page) or 'after_order' (only after checkout). The store's
			 * init answer carries it only when it isn't 'checkout'.
			 */
			personaliseTiming() {
				const value = this.model.env?.personaliseTiming;
				return value === 'either' || value === 'after_order' ? value : 'checkout';
			}
			/** Customization Required, for this product: never when it can be
			 *  personalised after checkout, whatever the store setting says. */
			requiresDesign() {
				return !!this.model.env?.settings?.forceCustomization && this.personaliseTiming() === 'checkout';
			}
			/** A short line under the buttons (or in their place), as text. */
			timingNote(text) {
				const base = this.model.ui.base;
				if (!base || !text) return;
				base.querySelector('.printapp-timing-note')?.remove();
				const note = document.createElement('p');
				note.className = 'printapp-timing-note';
				note.textContent = text;
				base.appendChild(note);
			}
			/** 'either': the editor as usual, with a note that later works too. */
			showTimingNote() {
				if (this.personaliseTiming() !== 'either') return;
				const lang = this.model.env?.language || {};
				this.timingNote(lang.personalise_later_note || 'You can also personalise this after checkout, using the link in your order confirmation email.');
			}
			/** 'after_order': no editor on this page, only a note. The cart button is
			 *  the store's own: nothing to hold. */
			renderAfterOrder() {
				this.fire('ui:create');
				this.loadStyling();
				this.setMainDiv();
				const lang = this.model.env?.language || {};
				this.model.ui.base?.replaceChildren();
				this.timingNote(lang.personalise_after_order_note || 'You personalise this after checkout: the link is in your order confirmation email.');
				this.bootStep('afterOrder', { afterOrder: true });
				this.fire('ui:created');
			}

			async createUi() {
				this.fire('ui:create');
				this.loadStyling();
						
				this.model.ui.frame = this.makeFrame();
				this.setMainDiv();
				this.handleDisplayMode();
				this.bootStep('frameInserted', { frame: {
					inserted: this.model.ui.frame.isConnected,
					src: this.model.ui.frame.src,
					referrerPolicy: this.model.ui.frame.referrerPolicy,
				} });
				this.watchFrame();
				//	The command UI rewrites the buttons' container, so the timing note
				//	goes in after it.
				this.createCommandUI().then(() => this.showTimingNote(), () => {});
				this.model.act.uiCreated = true;
				//	The store's custom CSS/JS before the cart button lookup: the
				//	lookup only takes a VISIBLE button, and a store whose theme CSS
				//	hides it and whose Print.App CSS shows it again left us holding
				//	nothing — Customization Required then never held the button
				//	back (support request, 2026-11-02).
				this.runCustomScripts();
				this.model.ui.cartButton = global.PrintAppClient.queryPrioritySelector(this.model.env?.settings?.cartButtonSelector || global.PrintAppClient.SELECTORS.cartButton, true);
				//	Held from the start, not from validation: a cold editor took
				//	over 10s to validate, and the button sat there clickable the
				//	whole time (merchant report, 2026-11-03). A failed or stalled
				//	boot gives it back (releaseCartBtn), so a broken editor
				//	never stops a sale.
				this.handleCartBtn();
				this.watchFilecheck();
				//	From the start, not from validation: a reloaded page can be on
				//	other options than its saved design before the editor is up.
				if (this.model.env.settings.displayMode !== 'mini') this.listenForCartPress();
				this.fire('ui:created');
			}
			/**
			 * Which editor app the iframe loads: '' is the classic (fabric)
			 * editor at the CDN root, 'pfx/' the printfx editor deployed
			 * beside it. The tenant's `usePrintFxEditor` setting decides;
			 * an explicit `engine` param ('pfx' | 'classic') overrides it,
			 * so QA can force either without touching tenant settings.
			 *
			 * This routes by TENANT. Per-design correction is the editors'
			 * own job: pfx dispatches unmigrated fabric designs back to
			 * classic when the tenant is not flagged (engineDispatch), and
			 * classic holds printfx-owned designs read-only
			 * (engineGuardService). Both apps live on the same origin, so
			 * frameDomain and every postMessage path stay exactly as-is.
			 */
			editorPath() {
				const engine = this.model.env.engine;
				if (engine === 'pfx' || engine === 'printfx') return 'pfx/';
				if (engine === 'classic') return '';
				return this.model.env.settings?.usePrintFxEditor ? 'pfx/' : '';
			}
			makeFrame() {
				let frame = document.createElement('iframe');
				//	The editor learns who embedded it from its referrer: it posts
				//	its handshake to that origin and checks the hostname against
				//	the domain. A page sending Referrer-Policy: no-referrer or
				//	same-origin (Django's and helmet's defaults) left it empty,
				//	and the editor booted and said nothing at all: no validation
				//	event, no app:ready (merchant report, 2026-10-28). The
				//	attribute outranks the page's policy for this one request,
				//	and the editor never needed more than the origin.
				frame.referrerPolicy = 'strict-origin';
				frame.src = `${global.PrintAppClient.ENDPOINTS.cdnBase}${this.editorPath()}index.html`;
				frame.title = 'Print.App';
				frame.addEventListener('load', () => this.watchBoot());
				frame.classList.add('printapp-frame');
				//	INLINE, not stylesheet: the frame is mounted before the CDN
				//	stylesheet arrives, and until then it renders as a raw
				//	unstyled iframe — visible, then animating shut when the CSS
				//	lands (late-applied styles DO run the scale transition).
				//	An inline display:none cannot lose that race. showApp clears
				//	it; from then on the stylesheet's scale(0) state owns hiding.
				frame.style.display = 'none';
				return frame;
			}

			setMainDiv() {
				this.model.ui.base = document.querySelector(this.model.env.commandSelector || '#pa-buttons');
			}

			//	What each saved design was saved with (rememberOptions), newest last.
			static SAVED_OPTIONS_KEY = 'printapp-saved-options';
			static SAVED_OPTIONS_MAX = 30;

			static DISPLAY_MODES = ['modal', 'inline', 'mini', 'dialog'];

			setDisplayClass(mode) {
				for (const m of global.PrintAppClient.DISPLAY_MODES) this.model.ui.frame.classList.remove(`printapp-display-${m}`);
				this.model.ui.frame.classList.add(`printapp-display-${mode}`);
			}

			handleDisplayMode() {
				if (!this.model.env.settings.displayMode) this.model.env.settings.displayMode = 'modal';

				if (this.model.env.settings.displayMode === 'mini' && !(this.model.env.settings.miniSelector || global.PrintAppClient.SELECTORS.mini)) {
					this.model.env.settings.displayMode = 'modal';
				}

				var mounted = false;
				switch (this.model.env.settings.displayMode) {
					case 'mini':
						this.setDisplayClass('mini');
						this.model.ui.frameParent = document.querySelector(this.model.env.settings.miniSelector || global.PrintAppClient.SELECTORS.mini);
						if (this.model.ui.frameParent) {
							this.model.ui.frameParent.innerHTML = '';
							this.model.ui.frameParent.appendChild(this.model.ui.frame);
							mounted = true;
						}
					break;
					case 'inline':
						this.setDisplayClass('inline');
						//	An empty or non-matching inlineSelector leaves nothing to
						//	mount into; fall through to the modal fallback below
						//	rather than stranding the frame off-DOM (dead Customize button).
						this.model.ui.frameParent = this.model.env.settings.inlineSelector ? document.querySelector(this.model.env.settings.inlineSelector) : null;
						if (this.model.ui.frameParent) {
							this.model.ui.frameParent.insertBefore(this.model.ui.frame, this.model.ui.frameParent.firstChild);
							mounted = true;
						}
					break;
					case 'dialog':
						//	Body-mounted like modal; the centered box, backdrop
						//	and expanded state are all CSS.
						this.setDisplayClass('dialog');
						document.body.appendChild(this.model.ui.frame);
						mounted = true;
					break;
				}

				if (!mounted) {
					this.model.ui.displayMode = this.model.env.settings.displayMode = 'modal';
					document.body.appendChild(this.model.ui.frame);
					this.setDisplayClass('modal');
				}

			}

			runCustomScripts() {
				if (this.model?.env?.settings?.customCss) {
					const tag = document.createElement('style');
					tag.setAttribute('type', 'text/css');
					tag.appendChild(document.createTextNode(this.model.env.settings.customCss));
					if (document.head) document.head.appendChild(tag);
				}
				if (this.model?.env?.settings?.customJs) {
					const tag = document.createElement('script');
					tag.setAttribute('type', 'text/javascript');
					tag.appendChild(document.createTextNode(this.model.env.settings.customJs));
					if (document.head) document.head.appendChild(tag);
				}
			}
			async createCommandUI() {
				if (!this.model.ui.base) return;
				await global.PrintAppClient.loadTag(`https://editor.print.app/js/petite-vue.js`);

				if (this.model?.env?.settings?.moveButtonsBefore) {
					const base = document.querySelector(this.model.env.settings.moveButtonsBefore);
					if (base) base.parentNode.insertBefore(this.model.ui.base, base);
				}
		
				// Using Petite-Vue's syntax for data binding
				const buttonClasses = this.model.env.settings.buttonsClass || 'button';
				this.model.ui.base.innerHTML = `
					<div id="print-app-container" class="printapp-commands" v-scope>
						<div class="printapp-commands-items">
							<div v-for="item in items" class="printapp-commands-item">
								<div v-if="item.type === 'label'" class="label">
									<label>{{item.title}}</label>
								</div>
								<div v-if="['button', 'upload'].includes(item.type)">
									<button @click.prevent.stop="clickEvt" :data-cmd="item.id" :name="item.id" class="button btn btn-primary">{{item.title}}</button>
								</div>
								<div v-if="item.type === 'input'">
									<label>{{item.title}}:</label>
									<input :data-title="item.title" @input="inputEvt" @focus="focusEvt" class="input" :type="item.inputType" :name="item.id" :placeholder="item.placeholder || ''" v-model="item.value" />
								</div>
								<div v-if="item.type === 'number'">
									<label>{{item.title}}:</label>
									<input :data-title="item.title" @input="inputEvt" @focus="focusEvt" class="input" type="number" :name="item.id" :max="item.maxValue" :min="item.minValue" :type="item.inputType" :name="item.id" :placeholder="item.placeholder || ''" v-model="item.value" />
								</div>
								<div v-if="item.type === 'textarea'">
									<label>{{item.title}}:</label>
									<textarea :data-title="item.title" @input="inputEvt" @focus="focusEvt" :row="item.rows" :name="item.id" :placeholder="item.placeholder || ''" v-model="item.value"></textarea>
								</div>
								<div @change="changeEvt" v-if="item.type === 'select'">
									<label>{{item.title}}:</label>
									<select :data-title="item.title" :value="item.value" :name="item.id">
										<option v-for="option in item.options" v-model="option.value">{{option.title || option.value}}</option>
									</select>
								</div>
								<div @change="changeEvt" v-if="item.type === 'switch'" class="switch-div">
									<label :for="item.id">{{item.title}}</label>
									<label class="switch">
										<input :data-title="item.title" :name="item.id" v-model="item.value" type="checkbox" />
										<span class="slider"></span>
									</label>
								</div>
								<div @change="changeEvt" v-if="item.type === 'option'">
									<label>{{item.title}}:</label>
									<div v-for="option in item.options" class="option">
										<input :data-title="item.title" type="radio" :name="option.id" v-model="option.value" />
										<label :for="option.id"></label>
									</div>
								</div>
							</div>
						</div>
						<button v-if="buttons.showCustomize" @click.prevent.stop="showApp" class="${buttonClasses} btn btn-primary">{{lang[ buttons.editMode ? 'resume' : 'customize' ]}}</button>
						<button v-if="buttons.showUpload" @click.prevent.stop="showApp" data-cmd="artwork" class="${buttonClasses} btn btn-primary">{{lang.upload_artwork}}</button>
						<button v-if="buttons.showClear" @click.prevent.stop="clearDesign" class="${buttonClasses} btn btn-primary">{{lang.clear}}</button>
					</div>`

				this.model.ui.vue = PetiteVue.reactive({
					lang: this.model.env.language || {
						customize: 'Personalise Design',
						upload_artwork: 'Upload your Artwork',
						resume: 'Resume Design',
						clear: 'Clear Design',
					},
					buttons: {
						showCustomize: true,
						showUpload: false,
						showClear: false,
						editMode: false,
					},
					items: [],
					showApp: this.showApp.bind(this),
					clearDesign: this.clearDesign.bind(this),
					clickEvt: this.controlClick.bind(this),
					changeEvt: this.controlChange.bind(this),
					inputEvt: this.controlInput.bind(this),
					focusEvt: this.controlFocus.bind(this),
				})

				PetiteVue.createApp(this.model.ui.vue).mount('#print-app-container')
			
				this.setCommandPref()
				this.updatePreviews()
			}

			controlClick(event) {
				let id = event?.target?.name,
					item = this.model.ui.vue.items.find(i => i.id === id);

				this.sendMsg('control:change', { eventType: 'click', data: item });
			}
			controlChange(event) {
				let id = event?.target?.name,
					item = this.model.ui.vue.items.find(i => i.id === id);

				this.touchMini();
				this.sendMsg('control:change', { eventType: 'change', data: item });
			}
			controlInput(event) {
				let id = event?.target?.name,
					item = this.model.ui.vue.items.find(i => i.id === id);

				this.touchMini();
				this.sendMsg('control:change', { eventType: 'input', data: item })
			}
			controlFocus(event) {
				let id = event?.target?.name,
					item = this.model.ui.vue.items.find(i => i.id === id);

				this.sendMsg('control:focus', { eventType: 'focus', data: item });
			}

			createControl(data) {
				if (!data?.type || !this.model.ui.vue) return;
				this.model.ui.vue.items.push(data);
			}
			
			setCommandPref() {
				if (!this.model.ui.vue) return;
				//	A Print Options widget that offers our designer as one of its
				//	artwork routes owns the product page's launch button: our own
				//	Customize / Upload / Clear would be a second, unpriced path
				//	beside it (the theme's add-to-cart, not the widget's).
				if (this.options?.offersProducer) {
					this.model.ui.vue.buttons.showCustomize = false;
					this.model.ui.vue.buttons.showUpload = false;
					this.model.ui.vue.buttons.showClear = false;
					this.model.ui.vue.buttons.editMode = false;
					return;
				}
				if (this.model.state.shown && ['mini', 'inline'].includes(this.model.env.settings.displayMode)) {
					this.model.ui.vue.buttons.showCustomize = false;
					this.model.ui.vue.buttons.showUpload = false;
					this.model.ui.vue.buttons.editMode = false;
					this.model.ui.vue.buttons.showClear = this.model.state.mode === 'edit-project'
					return;
				}

				if (this.model?.env?.artworkId?.length) {
					this.model.ui.vue.buttons.showUpload = true;
					if (!this.model.env?.designList?.length)
						return this.model.ui.vue.buttons.showCustomize = false;
				} else {
					this.model.ui.vue.buttons.showUpload = false;
				}

				switch (this.model.state.mode) {
					case 'edit-project':
						this.model.ui.vue.buttons.showCustomize = true;
						this.model.ui.vue.buttons.editMode = true;
						this.model.ui.vue.buttons.showClear = true;
					break;
					default:
						this.model.ui.vue.buttons.showCustomize = true;
						this.model.ui.vue.buttons.editMode = false;
						this.model.ui.vue.buttons.showClear = false;
					break;
				}
			}
			
			/**
			 * Stop the page scrolling behind the editor, remembering what to
			 * put back.
			 *
			 * Guarded: a second showApp without a close in between must NOT
			 * re-capture, or it stores the locked values as the "originals"
			 * and the page can never be unlocked again. That is reachable from
			 * a double click, or from two scripts both driving the app.
			 */
			lockScroll() {
				if (this.model.act.bodyStyles) return;
				this.model.act.bodyStyles = {
					overflow: document.body.style.overflow,
					position: document.body.style.position,
					html: document.documentElement.style.overflow
				};
			}

			/** Put the page back exactly as it was. Safe to call twice. */
			unlockScroll() {
				const saved = this.model.act.bodyStyles;
				if (!saved) return;
				document.body.style.overflow = saved.overflow;
				document.body.style.position = saved.position;
				document.documentElement.style.overflow = saved.html ?? '';
				this.model.act.bodyStyles = null;
			}

			showApp(event) {
				//	No editor on this page (personalised after checkout only)
				if (!this.model.ui.frame) return;
				this.fire('app:before:show');
				this.lockScroll();

				document.body.style.position = 'relative';
				//	Lift the boot-time inline hide (see makeFrame) so the
				//	stylesheet's printapp-shown rules can take over. A reopen
				//	mid-close animation also cancels the closing state.
				this.model.ui.frame.style.display = '';
				clearTimeout(this.model.act.closingTimer);
				this.model.ui.frame.classList.remove('printapp-closing');
				this.model.ui.frame.classList.add('printapp-shown');

				if (!this.model.isMobile) {
					switch (this.model.env.settings.displayMode) {
						case 'inline':
							this.model.ui.frame.style['max-height'] = '700px';
							this.model.ui.frame.style['margin-bottom'] = '2rem';
						break;
						case 'mini':
							this.model.ui.frameParent.style['min-height'] = '700px';
						break;
						default:
							document.body.style.overflow = document.documentElement.style.overflow = 'hidden';
						break;
					}
				} else {
					if (this.model.ui.frameParent) this.model.ui.frameParent.style['min-height'] = '100vh';
				}
				
				setTimeout(_ => this.model.ui.frame.style.filter = 'none', 1e3);
				this.model.state.shown = true;
				const showPayload = {
					artwork: event?.target?.dataset?.cmd === 'artwork',
					variant: global.PrintAppClient.getSelectedVariant(this.model.env.settings?.customVariantSelector),
					designId: event?.designId,
				};
				// A click DURING the iframe's boot has no messageSource yet
				// — the app:show would drop silently and the editor sits at
				// its empty shell (Help panel, bare canvas) with the frame
				// open. Queue it; the editor's announce flushes it. Kept
				// around regardless: appReady re-sends it as the final
				// reconciliation (messages in the boot window can be lost
				// even after the announce — seen live).
				this.model.act.lastShow = showPayload;
				if (!this.sendMsg('app:show', showPayload)) {
					this.model.act.pendingShow = showPayload;
				}
				this.setCommandPref();
				this.options?.onEditorOpened();

				this.fire('app:after:show');
			}

			/**
			 * Customization Required: no cart button until there is a design.
			 * Hidden with !important, because a stylesheet that forces the
			 * button on with !important (often the store's own Print.App CSS,
			 * undoing a theme that hides it) beats a plain inline style. On
			 * the way back the button gets exactly the inline display it had.
			 */
			handleCartBtn() {
				const button = this.model.ui.cartButton;
				if (!this.requiresDesign() || !button) return;
				//	MINI: a press on it saves the design first (watchMiniCart).
				if (this.model.act.miniCart) return this.releaseCartBtn();
				//	Filecheck's upload box owns Add to cart (watchFilecheck): it
				//	opens it for a design or an upload, so hiding it here would
				//	stop the shopper who uploads.
				if (this.model.act.filecheckGate) return this.releaseCartBtn();
				if (this.model.state.mode === 'new-project') {
					if (!this.model.ui.cartButtonStyle) this.model.ui.cartButtonStyle = {
						value: button.style.getPropertyValue('display'),
						priority: button.style.getPropertyPriority('display'),
					};
					button.style.setProperty('display', 'none', 'important');
				} else this.releaseCartBtn();
			}
			/**
			 * The theme replaced the cart button on its own: a variant change
			 * re-renders the add-to-cart block, and the new button showed while
			 * we held the old one, now off the page (merchant report,
			 * 2026-11-04). Take the new one, held if the old one was.
			 */
			rebindCartButton() {
				const held = this.model.ui.cartButton;
				if (!held || held.isConnected) return false;
				const button = global.PrintAppClient.queryPrioritySelector(this.model.env?.settings?.cartButtonSelector || global.PrintAppClient.SELECTORS.cartButton, true);
				if (!button) return false;
				const wasHeld = !!this.model.ui.cartButtonStyle;
				this.model.ui.cartButton = button;
				this.model.ui.cartButtonStyle = null;
				if (wasHeld) this.handleCartBtn();
				return true;
			}
			/** The cart button back exactly as handleCartBtn found it. */
			releaseCartBtn() {
				const button = this.model.ui.cartButton;
				if (!button || !this.model.ui.cartButtonStyle) return;
				const { value, priority } = this.model.ui.cartButtonStyle;
				//	A theme that had hidden it inline still gets it shown.
				if (value && value !== 'none') button.style.setProperty('display', value, priority);
				else button.style.removeProperty('display');
				this.model.ui.cartButtonStyle = null;
			}
			/**
			 * The editor has the design, but the adapters are still handing it
			 * to the store: WordPress posts it to admin-ajax.php, five seconds
			 * on a slow host. A cart press in that window added the line
			 * WITHOUT the design, and the page the press loads cancelled the
			 * handover, so the design never reached the store at all (INKIORE
			 * #328, 2026-11-30: a phone shopper pressed Add to cart straight
			 * after Submit; the order went through and nothing went to print).
			 *
			 * So the cart button waits while that work runs: marked busy, with
			 * a note, and a press is held rather than lost. Once the store has
			 * the design, a held press is made for the customer
			 * (addToCartWhenSettled). A handover that fails or stalls is said
			 * beside the button, and nothing is added without the design.
			 *
			 * Resolves { ok, pressed } once the button is free again.
			 */
			holdCartWhileSaving(work) {
				const pending = (work || []).filter(result => result && typeof result.then === 'function');
				if (!pending.length) return Promise.resolve({ ok: true, pressed: false });

				const lang = this.model.env.language || {},
					button = this.findCartButton(),
					hold = { pressed: false, button, form: button?.form || button?.closest?.('form') || null };
				this.model.act.cartHold = hold;
				this.listenForCartPress();
				if (button) {
					hold.ariaDisabled = button.getAttribute('aria-disabled');
					button.setAttribute('aria-disabled', 'true');
					button.classList.add('printapp-saving');
				}
				this.showCartNote(lang.add_to_cart_saving || 'Saving your design…', button);

				//	A store backend that never answers must not hold the button
				//	for good: past the cap it is released, and the customer told.
				const settled = Promise.allSettled(pending).then(results => results.every(result => result.status === 'fulfilled') ? 'ok' : 'failed'),
					waitMs = global.PrintAppClient.ADD_TO_CART_WAIT_MS,
					giveUpMs = Math.max(waitMs, global.PrintAppClient.ADD_TO_CART_GIVE_UP_MS);
				return Promise.race([
					settled,
					new Promise(resolve => setTimeout(() => resolve('slow'), waitMs)),
				]).then(first => {
					if (first !== 'slow') return first;
					//	Still going: keep holding (a press now is held, not lost), and say so.
					if (this.model.act.cartHold === hold)
						this.showCartNote(lang.add_to_cart_saving_long || 'Still saving your design… Keep this page open, it goes in your cart in a moment.', button);
					return Promise.race([
						settled,
						new Promise(resolve => setTimeout(() => resolve('stalled'), giveUpMs - waitMs)),
					]);
				}).then(outcome => {
					const ok = outcome === 'ok';
					//	A later save took the button over; it releases it.
					if (this.model.act.cartHold !== hold) return { ok, pressed: false };
					this.model.act.cartHold = null;
					if (button) {
						if (hold.ariaDisabled === null) button.removeAttribute('aria-disabled');
						else button.setAttribute('aria-disabled', hold.ariaDisabled);
						button.classList.remove('printapp-saving');
					}
					if (ok) document.getElementById('printapp-cart-note')?.remove();
					else this.showCartNote(outcome === 'failed'
						? (lang.add_to_cart_save_failed || 'Your design could not be added to the cart. Open the designer and submit it again, then press Add to Cart.')
						: (lang.add_to_cart_save_slow || 'Your design is taking longer than usual to save. Wait a moment, then press Add to Cart.'),
						this.findCartButton(), { scroll: hold.pressed });
					return { ok, pressed: hold.pressed };
				});
			}
			/**
			 * One capture listener for the page's life: during a hold it
			 * stops the customer's cart press before the theme sees it (an
			 * AJAX add hangs off the button's click, a classic add is the
			 * form's submit) and remembers it.
			 */
			listenForCartPress() {
				if (this.model.act.cartPressWatched) return;
				this.model.act.cartPressWatched = true;
				const stop = event => {
					const hold = this.model.act.cartHold || this.miniSaveHold();
					if (!hold) return this.stopForChangedOptions(event);
					if (!this.isCartPress(event, hold)) return;
					event.preventDefault();
					event.stopImmediatePropagation();
					if (hold.pressed) return;
					hold.pressed = true;
					const lang = this.model.env.language || {};
					this.showCartNote(lang.add_to_cart_saving_pressed || 'Saving your design… It goes in your cart in a moment.', hold.button);
					if (hold.mini) this.saveMiniForCart(hold);
				};
				window.addEventListener('click', stop, true);
				window.addEventListener('submit', stop, true);
			}
			/**
			 * DIALOG, FULL WINDOW and INLINE: the design is saved and the editor
			 * closed, then the customer picks another size (or shape, or text) on
			 * the product page. The price followed, the saved design did not: the
			 * order said 5 x 5 and the print PDF was still 3 x 3.
			 *
			 * So what the design was saved with is remembered: the answers of the
			 * options that decide what is printed (the editor marks their
			 * connectors `reshapes`). A cart press with other answers opens the
			 * designer, which takes them over, and once the customer saves, the
			 * design goes in the cart without a second press.
			 *
			 * Kept in the browser too, per project: after a reload the page is back
			 * on its default options while the design still has its own.
			 */
			rememberOptions(projectId) {
				const selectors = this.model.act.reshapers;
				if (!projectId || !selectors?.size) return;
				const answers = {};
				selectors.forEach(selector => {
					const answer = this.optionAnswer(selector);
					if (answer !== undefined) answers[selector] = answer;
				});
				const { SAVED_OPTIONS_KEY: key, SAVED_OPTIONS_MAX: max } = global.PrintAppClient;
				this.model.act.savedOptions = { projectId, answers };
				try {
					const { [projectId]: _, ...others } = global.PrintAppClient.parse(window.localStorage.getItem(key)) || {};
					window.localStorage.setItem(key, JSON.stringify(Object.fromEntries([...Object.entries(others).slice(1 - max), [projectId, answers]])));
				} catch (e) { /* no storage: this page view still remembers */ }
			}
			savedOptions() {
				const act = this.model.act, projectId = this.model.session?.projectId;
				if (act.savedOptions?.projectId !== projectId) {
					let answers;
					try { answers = global.PrintAppClient.parse(window.localStorage.getItem(global.PrintAppClient.SAVED_OPTIONS_KEY))?.[projectId]; } catch (e) { /* no storage */ }
					act.savedOptions = { projectId, answers: answers || {} };
				}
				return act.savedOptions.answers;
			}
			/** An option's answer now, as text; undefined when the page has no such option (yet). */
			optionAnswer(selector) {
				const Bridge = global.PrintAppClient.OptionsBridge;
				if (Bridge.targets(selector)) {
					const found = this.options?.ready && this.options.resolve(selector);
					if (!found) return undefined;
					const { value, unit } = this.options.read(found.field, found.axis);
					return JSON.stringify([value ?? null, unit ?? null]);
				}
				let element;
				try { element = global.PrintAppClient.deepQuery(selector); } catch (e) { /* a selector the browser can't parse */ }
				if (!element) return undefined;
				if (element.tagName === 'FIELDSET') element = element.querySelector('input:checked');
				if (['checkbox', 'radio'].includes(element?.type)) return JSON.stringify([element.value, element.checked]);
				return String((element && 'value' in element ? element.value : element?.textContent) ?? '').trim();
			}
			optionsChanged() {
				if (this.model.env?.settings?.displayMode === 'mini' || this.model.act.editorDown || !this.designIn()) return false;
				return Object.entries(this.savedOptions()).some(([selector, answer]) => {
					const now = this.optionAnswer(selector);
					return now !== undefined && now !== answer;
				});
			}
			stopForChangedOptions(event) {
				const button = this.findCartButton();
				if (!this.isCartPress(event, { button, form: button?.form || button?.closest?.('form') || null }) || !this.optionsChanged()) return;
				event.preventDefault();
				event.stopImmediatePropagation();
				const act = this.model.act;
				if (act.recheck) return;
				act.recheck = { told: false };
				//	Open already (INLINE, on the page): the customer is on it.
				if (!this.model.state.shown) this.showApp();
				if (act.rendered) this.tellOptionsChanged();
			}
			/** Said inside the designer, once there is a design on the canvas to look at. */
			tellOptionsChanged() {
				const recheck = this.model.act.recheck;
				if (!recheck || recheck.told) return;
				recheck.told = true;
				this.sendMsg('toast:show', {
					theme: 'info', duration: 10,
					message: this.model.env.language?.add_to_cart_options_changed || 'Your options changed after you saved. Check your design, then save it again to add it to the cart.',
				});
			}
			/** Once the editor has validated: a listener added before that never reaches it. */
			watchRendered() {
				const act = this.model.act;
				if (act.renderedWatched || this.model.env.settings.displayMode === 'mini') return;
				act.renderedWatched = true;
				this.on('content:loaded:rendered', () => {
					act.rendered = true;
					this.tellOptionsChanged();
				});
			}
			/**
			 * MINI: the designer is open on the page from the start, so there is
			 * no opening or closing it, and a shopper who fills in the fields and
			 * goes straight to Add to cart has done all the page asked. The cart
			 * button used to sit there held until they found "Preview & Save".
			 *
			 * Here the press does it for them: the editor saves the design as its
			 * own buttons do (required fields checked, every page uploaded), and
			 * once the store has it the press is made (addToCartWhenSettled). A
			 * design changed after its last save is saved again first.
			 *
			 * Only once the design is on the canvas: until then the button stays
			 * held as before.
			 */
			watchMiniCart() {
				const act = this.model.act;
				if (act.miniWatched || this.model.env.settings.displayMode !== 'mini') return;
				act.miniWatched = true;
				this.listenForCartPress();
				this.on('content:loaded:rendered', () => {
					if (act.miniCart) return;
					act.miniCart = true;
					act.miniDirty = !this.designIn();
					this.releaseCartBtn();
					this.options?.release();
					//	A gang sheet of unknown length still waits for its save.
					this.options?.applyForceCustomization();
				});
				//	The editor shows the finished piece before it saves: the press
				//	stands for both of its buttons.
				this.on('modes:preview:on', () => {
					if (act.miniSave) this.sendMsg('preview:submit');
				});
				this.on('modes:preview:off', () => this.touchMini());
				//	A required field is empty, or the save failed: the editor has
				//	said which, and nothing is submitted.
				this.on('toast:show', ({ data }) => {
					if (act.miniSave && ['warn', 'danger', 'error'].includes(data?.theme)) this.endMiniSave(false);
				});
			}
			/** The customer changed the design, or an option it follows, since it was saved. */
			touchMini() {
				if (this.model.act.miniCart) this.model.act.miniDirty = true;
			}
			/** What a cart press runs into while the MINI design is not saved. */
			miniSaveHold() {
				const act = this.model.act;
				if (act.miniSave) return act.miniSave;
				if (!act.miniCart || !act.miniDirty || act.editorDown) return null;
				const button = this.findCartButton();
				return { mini: true, pressed: false, button, form: button?.form || button?.closest?.('form') || null };
			}
			saveMiniForCart(hold) {
				this.model.act.miniSave = hold;
				hold.button?.classList.add('printapp-saving');
				hold.timer = setTimeout(() => this.endMiniSave(false), global.PrintAppClient.ADD_TO_CART_GIVE_UP_MS);
				this.sendMsg('preview:submit');
			}
			/** ok: the save arrived. Otherwise back to the design, with the reason beside the button. */
			endMiniSave(ok) {
				const hold = this.model.act.miniSave;
				if (!hold) return false;
				this.model.act.miniSave = null;
				clearTimeout(hold.timer);
				hold.button?.classList.remove('printapp-saving');
				document.getElementById('printapp-cart-note')?.remove();
				if (ok) return true;
				this.sendMsg('preview:cancel');
				const lang = this.model.env.language || {};
				this.showCartNote(lang.add_to_cart_check_design || 'Your design is not saved yet. Check the message in the designer, then press Add to Cart again.', hold.button);
				return false;
			}
			/**
			 * The cart button itself (or the Print Options widget's), or the
			 * cart form being sent, e.g. by Enter in the quantity box. Not the
			 * designer's own buttons, which sit inside the same form.
			 */
			isCartPress(event, hold) {
				const current = this.findCartButton();
				if (event.type === 'submit') {
					const form = event.target;
					return !!form && (form === hold.form || (!!current && form.contains?.(current)));
				}
				const selector = this.model.env?.settings?.cartButtonSelector || global.PrintAppClient.SELECTORS.cartButton,
					own = this.model.ui.base;
				for (const el of (event.composedPath?.() || [event.target])) {
					if (!(el instanceof Element)) continue;
					if (own && own.contains(el)) return false;
					if (el === current || el === hold.button) return true;
					try { if (el.matches(selector)) return true; } catch (e) { /* a merchant selector the browser can't parse */ }
				}
				return false;
			}
			/**
			 * After the handover: the press held during it, or "Add to cart on
			 * save" (the design's addToCartOnSave setting, where the editor
			 * marks the save addToCart), is made for the customer, once the
			 * store has the design. A failed or stalled handover was already
			 * said beside the button, and adds nothing.
			 */
			async addToCartWhenSettled(saving, data) {
				try {
					const { ok, pressed } = await saving;
					if (!ok || data?.saveForLater) return;
					if (pressed || data?.addToCart) await this.autoAddToCart(data);
				} catch (e) {
					console.error(e);
				}
			}

			/**
			 * A click, never form.submit(): cart drawers, upsell modals and
			 * AJAX-add themes all hang off the button's click, so this behaves
			 * exactly like the customer pressing it.
			 *
			 * Stores whose cart plugin needs something else can take over:
			 * a `printapp:addtocart` listener (customJs is the usual place)
			 * that calls preventDefault() gets the project and does the add
			 * itself.
			 *
			 * Anything that blocks the add is left to block it — a variant
			 * still to pick, required fields, another app's hold. Then the
			 * customer is pointed at the button to finish there.
			 */
			async autoAddToCart(data) {
				//	Resume + save again updates the SAME project in place, so
				//	the cart line already added on this page shows the change;
				//	a second press would add a duplicate line (AJAX carts and
				//	drawers don't reload the page in between).
				const projectId = data?.projectId || this.model.session?.projectId,
					added = (this.model.act.autoAdded ??= new Set());
				if (projectId && added.has(projectId)) return;

				const takeover = new CustomEvent('printapp:addtocart', {
					cancelable: true,
					detail: { projectId, data },
				});
				if (!document.dispatchEvent(takeover)) return;

				//	The button only just came back: the forceCustomization
				//	display restore and the widget's hold release paint on the
				//	next frame.
				await new Promise(resolve => setTimeout(resolve, 50));

				const button = this.findCartButton();
				if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true')
					return this.askManualAdd(button);

				//	Only where the browser itself would validate: a real submit
				//	button. AJAX themes use type="button" and never validate, so
				//	a hidden required input another app left in the form must
				//	not block us where the customer's own click goes through.
				const form = button.form;
				if (form && button.type === 'submit' && !form.noValidate && !button.formNoValidate
						&& form.checkValidity && !form.checkValidity()) {
					form.reportValidity?.();
					return this.askManualAdd(button);
				}

				button.click();
				if (projectId) added.add(projectId);

				//	Platforms that can tell whether the line landed (Shopify
				//	reads /cart.js) set confirmCartAdd. false = it didn't.
				if (typeof this.confirmCartAdd !== 'function') return;
				const landed = await this.confirmCartAdd(data);
				if (landed === false) {
					added.delete(projectId);
					this.askManualAdd(button);
				}
			}

			/**
			 * The Print Options widget, when it is on the page, owns
			 * add-to-cart. Otherwise the theme button we already hold — the
			 * adapters hang their own click handlers on it — unless the theme
			 * or a cart plugin has since swapped it out of the page.
			 */
			findCartButton() {
				const widgetCta = this.options?.ready && this.options.el?.shadowRoot?.querySelector('[part="cta"]');
				if (widgetCta) return widgetCta;
				const held = this.model.ui.cartButton;
				if (held?.isConnected && held.offsetParent) return held;
				const selector = this.model.env?.settings?.cartButtonSelector || global.PrintAppClient.SELECTORS.cartButton;
				const button = global.PrintAppClient.queryPrioritySelector(selector, true);
				if (button) this.model.ui.cartButton = button;
				return button || held;
			}

			/**
			 * The design is saved but the add didn't go through: bring the
			 * button into view with a note beside it. The note goes after the
			 * widget itself when the button sits in its shadow root.
			 */
			askManualAdd(button = this.findCartButton()) {
				const note = this.showCartNote(this.model.env.language?.add_to_cart_manual || 'Your design is saved. Press Add to Cart to finish your order.', button, { scroll: true });
				if (note) button?.addEventListener('click', () => note.remove(), { once: true });
			}
			/** One note beside the cart button at a time; the latest replaces it. */
			showCartNote(text, button = this.findCartButton(), { scroll = false } = {}) {
				const inShadow = typeof ShadowRoot !== 'undefined' && button?.getRootNode?.() instanceof ShadowRoot,
					anchor = inShadow ? this.options?.el : button;
				if (!anchor) return null;
				if (scroll) anchor.scrollIntoView?.({ behavior: 'smooth', block: 'center' });

				document.getElementById('printapp-cart-note')?.remove();
				const note = document.createElement('p');
				note.id = 'printapp-cart-note';
				note.className = 'printapp-cart-note';
				note.setAttribute('role', 'status');
				note.textContent = text;
				anchor.insertAdjacentElement('afterend', note);
				return note;
			}

			close() {
				// proxy to closeApp...
				this.closeApp();
			}
			destroyApp() {
				this.fire('app:before:destroy');
				//	Taking the iframe away is not the same as closing it: without
				//	these two the page keeps a scroll lock it can never shed, and
				//	the widget keeps listening to a client that no longer exists.
				this.unlockScroll();
				this.options?.dispose();
				window.removeEventListener('message', this.onMessage);
				clearTimeout(this.model.act.bootTimer);
				this.releaseCartBtn();
				//	No editor any more: Filecheck must not wait for a design from us.
				this.setEditorDown(true);
				this.unwatchFilecheck();
				this.model.ui.frame.remove();
				this.fire('app:after:destroy');
			}
			closeApp() {
				this.fire('app:before:close');

				//	Dropping printapp-shown also drops the z-index instantly,
				//	which slid the still-visible editor underneath the page
				//	before its shrink transition had run. printapp-closing pins
				//	the stacking level until the animation (.2s delay + .3s) is
				//	done; only then does the frame tuck back under the page.
				this.model.ui.frame.classList.add('printapp-closing');
				clearTimeout(this.model.act.closingTimer);
				this.model.act.closingTimer = setTimeout(() => this.model.ui.frame.classList.remove('printapp-closing'), 600);

				this.model.ui.frame.classList.remove('printapp-shown');
				//	A dialog closed while expanded must reopen at dialog size.
				this.model.ui.frame.classList.remove('printapp-dialog-expanded');
				this.unlockScroll();
				switch (this.model.env.settings.displayMode) {
					case 'mini':
					case 'inline':
						this.model.ui.frame.style['max-height'] = '0';
						this.model.ui.frame.style['margin-bottom'] = '0';
					break;
					default:
					
					break;
				}
				this.model.state.shown = false;
				//	Closed without saving: the next cart press asks again.
				this.model.act.recheck = null;
				this.setCommandPref();

				//	Release the add-to-cart hold HERE, not in the app:closed
				//	handler: closeApp() and close() are public, and a caller who
				//	uses them directly would otherwise leave the widget's CTA
				//	disabled with no way to re-enable it.
				this.options?.onEditorClosed();

				this.fire('app:after:close');
			}
			/**
			 * Editor-driven expand/shrink for the dialog display. The control
			 * lives inside the editor, which posts `app:display:toggle`; data
			 * may force a direction ({ expanded: true|false }), otherwise we
			 * toggle. No-op in every other display mode. The resulting state
			 * goes back out as `app:display:changed` so the editor (and any
			 * page listener) can keep its icon in sync.
			 */
			toggleDialogSize(data) {
				if (this.model.env.settings.displayMode !== 'dialog') return;
				const expanded = (typeof data?.expanded === 'boolean')
					? data.expanded
					: !this.model.ui.frame.classList.contains('printapp-dialog-expanded');
				this.model.ui.frame.classList.toggle('printapp-dialog-expanded', expanded);
				this.fire('app:display:changed', { expanded });
			}
			saved(value) {
				this.model.session = value;
				this.model.state.mode = 'edit-project';
			}
			/**
			 * Filecheck's upload box on the same product page, on any platform
			 * (its element's cart gate; filecheck.io docs, "Product
			 * customizers"). When it is there it owns Add to cart for both a
			 * design and an upload, so Customization Required stops hiding the
			 * button. We tell it whether our design is in the cart form; the
			 * last thing the shopper did owns the line:
			 * - designed last: Filecheck resets its upload;
			 * - uploaded last: its status says filesIn and our design leaves
			 *   the cart form (clearDesign: each platform clears its own fields).
			 * Neither side touches the other's fields. A page without Filecheck,
			 * or with Print Options (the widget owns the cart), never hears
			 * filecheck:ready, and nothing changes there.
			 */
			watchFilecheck() {
				const act = this.model.act;
				if (act.filecheckWatched) return;
				act.filecheckWatched = true;
				act.onFilecheckReady = event => {
					if (event?.detail?.gate !== true) return;
					act.filecheckGate = true;
					this.releaseCartBtn();
					//	Every ready gets an answer: Filecheck re-mounts its box
					//	after an add to cart, and the new one starts knowing nothing.
					this.tellFilecheck();
				};
				//	takeover: an upload made after our design passed. The design
				//	leaves the cart form without a reload, which would lose the upload.
				act.onFilecheckStatus = event => {
					if (event?.detail?.takeover !== true || !this.designIn()) return;
					this.clearDesign({ keepPage: true });
				};
				window.addEventListener('filecheck:ready', act.onFilecheckReady);
				window.addEventListener('filecheck:status', act.onFilecheckStatus);
				//	Filecheck may already be on the page: it answers with ready.
				this.tellFilecheck();
			}
			unwatchFilecheck() {
				const act = this.model.act;
				if (!act.filecheckWatched) return;
				window.removeEventListener('filecheck:ready', act.onFilecheckReady);
				window.removeEventListener('filecheck:status', act.onFilecheckStatus);
				act.filecheckWatched = false;
				act.filecheckGate = false;
			}
			/** The editor can't be used (a stalled boot, the frame removed): a design is
			 *  then not required, so a broken editor never stops a sale. A late
			 *  validation makes it usable again. */
			setEditorDown(down) {
				if (!!this.model.act.editorDown === !!down) return;
				this.model.act.editorDown = !!down;
				this.tellFilecheck();
			}
			/** Our design is in the cart form: saved, and not cleared since. */
			designIn() {
				return this.model.state.mode === 'edit-project' && !!this.model.session?.projectId;
			}
			tellFilecheck() {
				if (!this.model.act.filecheckWatched) return;
				const lang = this.model.env?.language || {};
				try {
					window.dispatchEvent(new CustomEvent('filecheck:alternative', { detail: {
						source: 'printapp',
						done: this.designIn(),
						required: this.requiresDesign() && !this.model.act.editorDown,
						message: lang.filecheck_using_design || 'Using your design. Upload a file to use it instead.',
					} }));
				} catch (e) { /* no CustomEvent: an old browser keeps the old behaviour */ }
			}
			/** keepPage: clear the cart fields and storage without the reload the
			 *  platform adapters otherwise do after a reset. */
			clearDesign({ keepPage = false } = {}) {
				this.model.state.mode = 'new-project';
				this.setCommandPref();
				this.options?.onDesignCleared();
				this.fire('app:project:reset', { projectId: this.model.session.projectId, ...(keepPage ? { keepPage: true } : {}) });
				this.tellFilecheck();
			}
			/**
			 * The editor could not load the remembered project (its content
			 * is gone, or the record is broken). Holding on to it would
			 * re-open the same dead project on every click, so forget it:
			 * the next open starts a new design.
			 */
			staleProject(data) {
				const projectId = this.model.session?.projectId || this.model.env?.projectId;
				delete this.model.env.projectId;
				this.model.session = {};
				this.closeApp();
				this.clearDesign();
				this.fire('app:design:failed', { ...(data || {}), projectId }, true);
			}
			updatePreviews() {
				if (this.model?.env?.settings?.retainProductImages) return;
				if (!this.model?.env?.previewsSelector && !this.model?.env?.settings?.customPreviewSelector) return;

				var previews = this.model?.session?.previews || this.model.env.previews;
				if (typeof previews === 'string') previews = global.PrintAppClient.parse(previews);

				const previewBase = document.querySelector(this.model?.env?.settings?.customPreviewSelector || this.model.env.previewsSelector);
				if (!previewBase || !previews?.length) return;

				// Cache-buster must be query-aware: pfx preview URLs are
				// bare (…png) and appending `&r=` there makes the CDN key
				// literally "…png&r=…" — a guaranteed miss. Classic URLs
				// already carry a query string and keep using `&`.
				if (this.model?.state?.mode === 'edit-project')
					previews = previews.map(p => ({ ...p, url: `${p.url}${String(p.url).includes('?') ? '&' : '?'}r=${Math.random()}` }));

				this.disposeScene();
				previewBase.innerHTML =
					`<div class="printapp-previews">
						<div class="printapp-previews-main">
							<img src="${previews[0].url}"/>
						</div>
						<div class="printapp-previews-thumbnails">
							${(previews.length > 1) ? previews.map((p, i) => `<div><img src="${p.url}" onclick="if (window.printAppInstance) window.printAppInstance.changeMainPreviewImage(this.src, ${i})"/></div>`).join('') : ''}
						</div>
					</div>`;
				// The design on its 3D Scene (the editor saved the scene's
				// pages with the submit); the flat image stays until it's up.
				const scene = this.model?.session?.scene;
				if (scene?.spec && scene.pages?.length) this.showScene(previewBase.querySelector('.printapp-previews-main'), scene);
			}
			changeMainPreviewImage(newSrc, index) {
				if (this.scene && Number.isInteger(index)) return this.scene.setPage(index + 1);
				const mainImage = document.querySelector('.printapp-previews-main img');
				if (mainImage) mainImage.src = newSrc;
			}
			/**
			 * 3D gallery: the scene viewer (editor.print.app/js/scene-viewer.js,
			 * three.js inside, loaded only for designs with a scene) in place of
			 * the main preview image. Anything that stops it (no WebGL, a page
			 * image that won't load) puts the image back.
			 */
			async showScene(main, scene) {
				if (!main || !global.PrintAppClient.webgl()) return;
				try {
					const viewer = await global.PrintAppClient.loadSceneViewer();
					if (!viewer?.mountScenePreview || !main.isConnected) return;
					const box = document.createElement('div');
					box.className = 'printapp-previews-scene';
					const image = main.querySelector('img');
					const handle = viewer.mountScenePreview(box, {
						spec: scene.spec,
						artworkMm: scene.artworkMm,
						pages: scene.pages,
						title: scene.title || '3D preview',
					});
					this.scene = handle;
					main.classList.add('printapp-scene');
					main.appendChild(box);
					if (image) image.style.display = 'none';
					handle.on('failed', () => {
						if (this.scene === handle) this.disposeScene();
						main.classList.remove('printapp-scene');
						if (image) image.style.display = '';
					});
				} catch (e) {
					console.warn('[print.app] 3D preview unavailable:', e?.message || e);
				}
			}
			disposeScene() {
				this.scene?.dispose();
				this.scene = null;
			}

			appReady() {
				if (this.model.env.autoShow) return this.showApp();
				// RECONCILIATION: app:ready is the one message proven to
				// arrive in both directions — if the customer opened the
				// frame during boot and the editor never acknowledged the
				// show (the early app:show can get lost around the boot
				// window even after the announce), tell it again here.
				// Editor-side show() is idempotent and the one-load-per-
				// design guard dedupes any overlap.
				if (this.model.state.shown) {
					this.sendMsg('app:show', this.model.act.lastShow || {});
				}
			}

			/**
			 * A frame that loads and then stays silent is the one failure the
			 * page cannot see: no validation event, no app:ready, no error.
			 * Each frame load (the engine handoff to /pfx/ is a second one)
			 * re-arms it. Say which step stalled, so whoever opens the
			 * console knows where to look.
			 *
			 * Counted, not ordered: the announce often lands BEFORE the
			 * frame's load event (anything still loading holds load back),
			 * and validation can too. A document that already announced
			 * must not get a "has not responded" warning after the fact.
			 */
			watchBoot() {
				const boot = this.model.boot;
				this.bootStep('frameLoaded', { loads: boot.loads + 1, stalled: null });
				if (boot.announces >= boot.loads) return;
				this.stall('announce',
					`The editor frame loaded but has not responded after ${global.PrintAppClient.BOOT_WARN_MS / 1000}s. ` +
					'It sends its first message to the origin in its referrer: a browser setting or privacy extension that strips referrers stops it, ' +
					'as does an extension or content filter blocking editor.print.app. ' +
					'Switch the DevTools console to the editor.print.app frame to see its own errors.'
				);
			}

			/** The frame is in the page; its editor page has to load. A DNS failure never fires load at all. */
			watchFrame() {
				this.stall('load',
					`The editor page has not loaded after ${global.PrintAppClient.BOOT_WARN_MS / 1000}s. ` +
					'Check that editor.print.app resolves and is reachable from this network: DNS, a proxy or a content filter can stop it.'
				);
			}

			/** The editor answered; now it has to reach our servers to validate. */
			watchValidation() {
				const boot = this.model.boot;
				this.bootStep('announced', { announces: boot.announces + 1, stalled: null });
				this.stall('validation',
					`The editor started but has not validated after ${global.PrintAppClient.BOOT_WARN_MS / 1000}s. ` +
					'It validates over a WebSocket to Print.App\'s servers: check the editor.print.app frame\'s network requests for a blocked WebSocket ' +
					'(proxies and security software can block them).'
				);
			}

			/** Arm the watchdog for the next step: the console and the status report the same stall. */
			stall(step, message) {
				const act = this.model.act;
				clearTimeout(act.bootTimer);
				const timer = act.bootTimer = setTimeout(async () => {
					//	A host that does not resolve still "loads": the frame
					//	gets the browser's own error page and fires load like
					//	any other. Ask the network once, so a DNS failure is not
					//	reported as a silent editor.
					if (step === 'announce' && !(await this.editorReachable())) {
						step = 'unreachable';
						message = `The editor frame shows the browser's error page: ${this.model.ui.frame.src} did not answer from this page. ` +
							'Check that editor.print.app resolves and is reachable from this network: DNS, a proxy, a content filter or this page\'s Content-Security-Policy can stop it.';
					}
					//	The boot moved on while we asked.
					if (timer !== act.bootTimer) return;
					//	No editor to design in: the customer can still buy. A late
					//	validation holds the button again.
					this.releaseCartBtn();
					this.setEditorDown(true);
					if (!this.model.ui.frame?.isConnected) return;
					this.bootStep('stalled', { stalled: step });
					console.warn(`[Print.App] ${message}`);
				}, global.PrintAppClient.BOOT_WARN_MS);
			}

			/** Whether the editor's host answers this page at all. An opaque reply is enough. */
			async editorReachable() {
				try {
					await window.fetch(this.model.ui.frame.src, { mode: 'no-cors', cache: 'no-store' });
					return true;
				} catch (e) {
					return false;
				}
			}

			/**
			 * How far the editor frame got, for a page that needs to tell a
			 * stalled boot from a slow one. One editor page is one load, one
			 * announce, one validation and one ready; the handoff to /pfx/ is a
			 * second page, so the counters can reach 2. Counts and timings only:
			 * a page can log it, or send it to us, as it is.
			 */
			getBootStatus() {
				const 	{ t0, ...boot } = this.model.boot,
						page = Math.max(boot.loads, boot.announces);
				const stage = boot.validation === 'failed' ? 'failed'
					: !boot.frame.inserted ? 'settings'
					: !page ? 'loading'
					: boot.readies >= page ? 'ready'
					: boot.validations >= page ? 'validated'
					: boot.announces >= page ? 'announced'
					: 'loaded';
				return JSON.parse(JSON.stringify({ startedAt: new Date(t0).toISOString(), stage, ...boot }));
			}

			/** Record a boot step (ms since construction) and tell any app:boot:status listener. */
			bootStep(step, changes = {}) {
				const boot = this.model.boot;
				Object.assign(boot, changes);
				boot.elapsed[step] = Date.now() - boot.t0;
				this.fire('app:boot:status', this.getBootStatus(), true);
			}

			validationComplete() {
				this.handleCartBtn()
				if (this.model.env.settings.displayMode === 'mini') {
					this.showApp();
					this.watchMiniCart();
				}
				this.watchRendered();
			}

			sendMsg(event, data, handle) {
				const message = JSON.stringify({ event, data });

				const handler = handle || this.model.ui.messageSource;
				if (!handler) return false;
				handler.postMessage(message, global.PrintAppClient.ENDPOINTS.frameDomain);
				return true;
			}

			handleMsg (event) {
				if (event.origin !== global.PrintAppClient.ENDPOINTS.frameDomain) return;
				//	Merchant pages forward editor messages to us by hand (shims
				//	written against the old window.onmessage slot keep calling
				//	printAppInstance.handleMsg), so the same Event can arrive twice —
				//	and a duplicated announce reply double-drives the editor's
				//	validate. Same-object identity is the dedupe.
				if (event === this.model.act.lastMsgEvent) return;
				this.model.act.lastMsgEvent = event;
				//	Listeners stack where the old slot replaced, so with two clients on
				//	one page each would hear the other's editor. Only our own frame's
				//	messages are ours (no frame yet = nothing to confuse it with).
				const own = this.model.ui.frame?.contentWindow;
				if (own && event.source !== own) return;
				
				const message = global.PrintAppClient.parse(event.data);

				if (message) {
					switch (message.event) {
						case global.PrintAppClient.EDITOR_NAME:
							this.model.ui.messageSource = event.source;
							this.watchValidation();
							if (this.sendMsg(global.PrintAppClient.NAME, this.model.env))
								this.bootStep('configSent', { configsSent: this.model.boot.configsSent + 1 });
							// The customer clicked while the editor was still
							// booting — deliver the show it missed.
							if (this.model.act.pendingShow) {
								this.sendMsg('app:show', this.model.act.pendingShow);
								this.model.act.pendingShow = null;
							}
						break;
						case 'app:ready':
							this.bootStep('ready', { readies: this.model.boot.readies + 1 });
							this.appReady();
							this.fire(message.event, message.data, true);
						break;
						case 'app:saved':
							this.model.state.saved = true;
							//	A save made for a cart press (MINI, or options changed since
							//	the last save) goes on to the cart.
							this.model.act.miniDirty = false;
							const recheck = this.model.act.recheck;
							this.model.act.recheck = null;
							if ((this.endMiniSave(true) || recheck) && message.data && !message.data.saveForLater) {
								message.data.addToCart = true;
								//	Their own press, not a repeat of ours: it always adds.
								this.model.act.autoAdded?.delete(message.data.projectId);
							}

							if (message.data && message.data.mode && !message.data.mode.includes('artwork'))
								message.data.mode = 'edit-project';

							this.saved(message.data);
							this.rememberOptions(message.data?.projectId);
							const adapterWork = this.fire(message.event, message.data, true),
								saving = this.holdCartWhileSaving(adapterWork);
							// MINI display: the frame IS the product visual —
							// collapsing it on save left a blank gallery (the
							// mini mount replaced its contents, so there is no
							// element for updatePreviews to fill). The editor
							// holds preview mode after submit (read-only, the
							// finished piece), so the frame simply stays.
							if (this.model.env.settings.displayMode !== 'mini') {
								this.closeApp();
								this.updatePreviews();
							}
							this.setCommandPref();
							this.handleCartBtn();
							this.tellFilecheck();
							this.options?.onDesignSaved(message.data);
							this.addToCartWhenSettled(saving, message.data);
						break;
						case 'app:design:failed':
							this.staleProject(message.data);
						break;
						case 'app:closed':
							this.model.state.closed = true;
							this.fire(message.event, message.data, true);
							this.closeApp();	//	releases the hold for us
							this.setCommandPref();
						break;
						case 'app:display:toggle':
							this.toggleDialogSize(message.data);
							this.fire(message.event, message.data, true);
						break;
						case 'app:validation:success':
							clearTimeout(this.model.act.bootTimer);
							this.setEditorDown(false);
							this.bootStep('validated', { validations: this.model.boot.validations + 1, validation: 'success', validationReason: null, stalled: null });
							this.model.settings = message.data.settings;
							this.fire(message.event, message.data, true);
							this.validationComplete()
						break;
						case 'app:validation:failed':
							clearTimeout(this.model.act.bootTimer);
							//	The editor's reason is a short code ('domain mismatch'); anything else stays out of the status.
							this.bootStep('validated', { validation: 'failed', validationReason: typeof message.data === 'string' ? message.data.slice(0, 80) : null, stalled: null });
							this.unload(message.data);
							this.fire(message.event, message.data, true);
						break;
						case 'control:create':
							this.createControl(message.data)
						break;
						case 'element:listen':
							if (message.data?.reshapes && message.data.selector)
								(this.model.act.reshapers ??= new Set()).add(message.data.selector);
							this.hookElement(message.data)
						break;
						case 'element:update':
							this.updateElement(message.data)
						break;
						default:
							this.fire(message.event, message.data, true);
						break;
					}
				}
			}

			updateElement(data) {
				if (!data?.selector) return;
				//	pageCount reports { count }; every consumer below wants the number.
				//	Unwrapped ONCE here so the widget path and the DOM path agree —
				//	through the widget, Number({count}) is NaN and the mode wrote nothing.
				data = { ...data, value: global.PrintAppClient.OptionsBridge.unwrapValue(data.value) };
				//	Print Options fields live in a shadow root and are owned by Vue:
				//	they take a value through the widget's API, never through the DOM.
				if (global.PrintAppClient.OptionsBridge.targets(data.selector))
					return this.options?.update(data);

				const element = global.PrintAppClient.deepQuery(data.selector);
				if (!element) return;

				this.model.state._pauseDispatch = true;

				switch (element.tagName) {
					case 'SELECT':
						if (typeof data.selectedIndex !== 'undefined') {
							element.selectedIndex = data.selectedIndex;
						} else if (typeof data.value !== 'undefined') {
							element.value = data.value;
						}
						element.dispatchEvent(new window.Event('change', { bubbles: true }));
					break;
					case 'FIELDSET':
						let input;
						if (typeof data.selectedIndex !== 'undefined') {
							input = element.querySelectorAll('input')[data.selectedIndex];
						} else if (typeof data.value !== 'undefined') {
							input = element.querySelector(`input[value="${data.value}"]`);
						}
						if (input) {
							input.checked = true;
							input.dispatchEvent(new window.Event('change', { bubbles: true }));
						}
					break;
					case 'INPUT':
						//	A radio group (Shopify Dawn's swatches and pills, addressed as
						//	`input[name="Color"]:checked`): the selector resolves to the CHECKED
						//	radio, and writing its value RENAMED that option ("Black" became
						//	"White") and switched the variant. Select the radio that carries the
						//	value instead, and only when it isn't already selected.
						if (element.type === 'radio') {
							const radio = global.PrintAppClient.radioFor(element, data.value);
							if (radio && !radio.checked) {
								radio.checked = true;
								radio.dispatchEvent(new window.Event('input', { bubbles: true }));
								radio.dispatchEvent(new window.Event('change', { bubbles: true }));
							}
							break;
						}
						element.value = data.value;
						element.dispatchEvent(new window.Event('input', { bubbles: true }));
						element.dispatchEvent(new window.Event('change', { bubbles: true }));
					break;
				}
				setTimeout(() => this.model.state._pauseDispatch = false, 100);
			}

			hookElement(data) {
				if (!data?.selector) return;
				//	Same reason as updateElement: the widget is subscribed to by
				//	event, not by walking the DOM for a select/input/fieldset.
				if (global.PrintAppClient.OptionsBridge.targets(data.selector))
					return this.options?.hook(data);

				let element;
				try {
					element = global.PrintAppClient.deepQuery(data.selector);
				} catch (e) { console.error(e) }
				if (!element) return;

				const elementValues = target => {
					switch (target.tagName) {
						case 'SELECT':
							return {
								value: target.value,
								text: target.options[target.selectedIndex]?.text,
								values: [...target.options].map(o => ({ value: o.value, text: o.text, title: o.text, selected: o.selected })),
								selectedIndex: target.selectedIndex,
								type: target.tagName,
							};
						case 'INPUT':
							return {
								value: target.value,
								checked: target.checked,
								type: target.tagName,
							};
						case 'FIELDSET':
							return {
								value: target.querySelector('input:checked').value,
								values: [...target.querySelectorAll('input')].map(i => ({ value: i.value, selected: i.checked })),
								selectedIndex: [...target.querySelectorAll('input')].findIndex(i => i.checked),
								type: target.tagName,
							};
					}
					//	Anything else (a price <span>, a total <div>): its text. Read
					//	back into the editor so the builder can show the live price.
					return { value: (target.textContent || '').trim(), type: 'TEXT' };
				};

				// send the initial value...
				this.sendMsg(data.callbackEvent, {
					selector: data.selector,
					...elementValues(element),
					event: 'init',
					callbackData: data.callbackData,
				})

				// then add the event listener... (text nodes have no change event:
				// watch their content instead - themes rewrite the price node)
				if (!['SELECT', 'INPUT', 'FIELDSET', 'BUTTON', 'TEXTAREA'].includes(element.tagName)) {
					const observer = new MutationObserver(() => {
						if (this.model.state._pauseDispatch) return;
						this.touchMini();
						this.sendMsg(data.callbackEvent, {
							selector: data.selector,
							...elementValues(element),
							event: 'change',
							callbackData: data.callbackData,
						});
					});
					observer.observe(element, { childList: true, characterData: true, subtree: true });
					return;
				}
				//	A radio group: listen to the whole group, by name, on the document. The
				//	element found above is just the radio checked right now; a radio fires
				//	`change` only when it becomes checked (never when it is left), and themes
				//	re-render their variant pickers on every change, so a listener on it went
				//	deaf after the first pick. Once per group and connector. A group inside a
				//	shadow root is listened to there: `change` does not cross out of one.
				if (element.tagName === 'INPUT' && element.type === 'radio' && element.name) {
					const key = `${element.name}|${data.callbackEvent}|${JSON.stringify(data.callbackData || {})}`;
					this.model.state._radioHooks ??= new Set();
					if (this.model.state._radioHooks.has(key)) return;
					this.model.state._radioHooks.add(key);
					(element.getRootNode?.() || document).addEventListener('change', evt => {
						const target = evt.target;
						if (!target || target.tagName !== 'INPUT' || target.type !== 'radio') return;
						if (target.name !== element.name || !target.checked) return;
						if (this.model.state._pauseDispatch) return;
						this.touchMini();
						this.sendMsg(data.callbackEvent, {
							selector: data.selector,
							...elementValues(target),
							event: 'change',
							callbackData: data.callbackData,
						});
					});
					return;
				}
				//	Everything else that fires an event (a select, a fieldset, a text input, a
				//	button): listen from the element's root, and find the element again by its
				//	selector on every event, for the same reason as the radio group above. A
				//	theme that replaces its variant dropdown when a variant is picked (Athens
				//	swaps the whole <select>) left a listener on the element hearing the first
				//	pick and none after it, so a designer already loaded kept the old size.
				//	Capture: a theme's own handler cannot stop the event before it gets here.
				//	Once per selector and connector — a design load registers again, and each
				//	registration used to add a listener and so another copy of every message.
				const eventType = (element.tagName === 'BUTTON') ? 'click' : 'change';
				const key = `${data.selector}|${eventType}|${data.callbackEvent}|${JSON.stringify(data.callbackData || {})}`;
				this.model.state._elementHooks ??= new Set();
				if (this.model.state._elementHooks.has(key)) return;
				this.model.state._elementHooks.add(key);
				(element.getRootNode?.() || document).addEventListener(eventType, evt => {
					if (this.model.state._pauseDispatch) return;
					let current;
					try { current = global.PrintAppClient.deepQuery(data.selector); } catch (e) { return; }
					//	the element as the page has it now, or something inside it
					if (!current || (evt.target !== current && !current.contains(evt.target))) return;

					this.touchMini();
					this.sendMsg(data.callbackEvent, {
						selector: data.selector,
						...elementValues(evt.target),
						event: eventType,
						callbackData: data.callbackData,
					})
				}, true)
			}

			unload(data) {
				if (this.model.ui.base) {
					this.model.ui.base.innerHTML = typeof data === 'string' ? data : '';
				}
				//	Same as destroyApp: the frame is going, so the page must get
				//	its scrolling back and the widget must stop listening to us.
				this.unlockScroll();
				this.options?.dispose();
				this.releaseCartBtn();
				this.setEditorDown(true);
				this.unwatchFilecheck();
				if (this.model.ui.frame && this.model.ui.frame.parentNode) {
					this.model.ui.frame.parentNode.removeChild(this.model.ui.frame);
				}
			}

			// Always use this to prevent JS from crashing due to json parsing errors
			static parse(string) {
				if (!string) return;
				try {
					let data = JSON.parse(string);
					return data || string;
				} catch (e) {  }
			}

			on (type, fnc) {	// proxy to addEventListener
				this.addEventListener(type, fnc);
			}
			addEventListener (type, fnc) {
				let handlers = this.handlers[type], i, len;
				if (typeof handlers === 'undefined') handlers = this.handlers[type] = [];
				for (i = 0, len = handlers.length; i < len; i++) {
					if (handlers[i] === fnc) return;
				}
				handlers.push(fnc);
				this.sendMsg('events:listen', { type });
			}

			off (type, fnc) {		// proxy to removeEventListener
				this.removeEventListener(type, fnc);
			}
			removeEventListener (type, fnc) {
				let handlers = this.handlers[type], i, len;
				if (handlers instanceof Array) {
					for (i = 0, len = handlers.length; i < len; i++) {
						if (handlers[i] === fnc) {
							handlers.splice(i, 1);
							break;
						}
					}
				}
			}

			/**
			 * Returns what the handlers returned. app:saved holds the cart
			 * button on these (holdCartWhileSaving), so a handler that does
			 * async work (posting the project to the store's backend, say)
			 * MUST return its promise — fire-and-forget work races the cart
			 * click — and must reject when the store did not take it.
			 */
			fire (type, data, fromFrame) {
				let handlers = this.handlers[type], i, len, invoked,
					event = { type, data }, results = [];
				if (handlers instanceof Array) {
					handlers = handlers.concat();
					for (i = 0, len = handlers.length; i < len; i++) {
						results.push(handlers[i].call(this, event));
						invoked = true;
					}
				}
				if (!invoked && !fromFrame) this.sendMsg(type, data);
				return results;
			}

			manageCartPage() {
				switch (this.model.state.client) {
					case 'ps':

					break;
				}
			}
			managePage() {
				if (this.model.state.page === 'cart') return this.manageCartPage();
			}

			initCook() {
				if (this.model.env?.cookieKey) {
					const check = document.cookie.match(new RegExp('(^| )' + this.model.env.cookieKey + '=([^;]+)'));
					if (!check) {
						const value = Math.random().toString(36).substring(2, 15) + '.' + Math.random().toString(36).substring(2, 15);
						const age = 60 * 60 * 24 * 30;
						document.cookie = `${this.model.env.cookieKey}=${value}; path=/; max-age=${age}; SameSite=Lax`;
					}
				}
			}

			static async comm(url, data, method = 'POST', useFormData = false) {
				let cType, formData;
					
				if (data && method === 'GET') {
					formData = [];
					for (let _key in data) {
						if (typeof data[_key] !== 'undefined' && data[_key] !== null) formData.push(encodeURIComponent(_key) + '=' + encodeURIComponent(data[_key]));
					}
					formData = formData.join('&').replace(/%20/g, '+');
				} else if (method === 'POST' || method === 'PUT') {
					if (useFormData) {
						cType = 'multipart/form-data';
						formData = new window.FormData();
						for (let _key in data) {
							if (typeof data[_key] !== 'undefined' && data[_key] !== null) formData.append(_key, data[_key]);
						}
					} else {
						cType = 'application/x-www-form-urlencoded';
						if (data) formData = JSON.stringify(data);
					}
				} else if (method === 'GET') {
					cType = 'text/plain';
					if (formData) url += `?${formData}`;
					formData = undefined;
				}
				
				if (url.indexOf('//s3') === 0) url = `https:${url}`;
				if (url.indexOf('https://') !== 0) url = `${global.PrintAppClient.ENDPOINTS.apiBase}${url}`;
				
				const   headers = new window.Headers();
				if (cType) headers.append('Content-Type', cType);
				
				window.fetch(url, { method: method, headers: headers, body: formData })
					.then(d => {
						return d ? global.PrintAppClient.parse(d) : d;
					}).then(response => {
						if (response?.statusCode > 299) return response.message;
						if (typeof response?.sessToken !== 'undefined') {
							Storage.setSessToken(response.sessToken);
							delete response.sessToken;
						}
						return response;
					})
			}

			static getRootCoords(elem) {
				let rect = elem.getBoundingClientRect();
			
				// get scroll positions
				let scrollTop = window.pageYOffset || document.documentElement.scrollTop;
				let scrollLeft = window.pageXOffset || document.documentElement.scrollLeft;
			
				// calculate and return the coordinates
				return {
					top: rect.top + scrollTop,
					left: rect.left + scrollLeft,
					width: rect.width,
					height: rect.height
				};
			}

			static getSelectedVariant(custom) {
				let variation = document.querySelector(custom || global.PrintAppClient.SELECTORS.variation);
				if (variation) return variation.value;
				const 	search = window.location.search,
						regex = /[?&](variation|variant)=([^&]*)/i;
				let match = search.match(regex);
				return match ? match[2] : undefined;
			}

			/** The radio in `radio`'s group (same name, same form or document) whose value
			 *  is `value`, or null. */
			static radioFor(radio, value) {
				const scope = radio.form || radio.getRootNode?.() || radio.ownerDocument || document;
				return [...scope.querySelectorAll('input[type="radio"]')]
					.find(input => input.name === radio.name && input.value === String(value)) || null;
			}

			/**
			 * document.querySelector, then the same inside open shadow roots: page
			 * builders such as Instant render the product section, size fields and
			 * all, into one. The light DOM answers first, so a page without shadow
			 * roots behaves exactly as before.
			 */
			static deepQuery(selector) {
				const found = document.querySelector(selector);
				if (found) return found;
				const search = root => {
					for (const element of root.querySelectorAll('*')) {
						if (!element.shadowRoot) continue;
						const hit = element.shadowRoot.querySelector(selector) || search(element.shadowRoot);
						if (hit) return hit;
					}
					return null;
				};
				return search(document);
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

			/** The 3D scene viewer (window.FilecheckStage), fetched once. */
			static loadSceneViewer() {
				if (window.FilecheckStage) return Promise.resolve(window.FilecheckStage);
				return (this._sceneViewer ??= new Promise((resolve, reject) => {
					const tag = document.createElement('script');
					tag.async = true;
					tag.onload = () => resolve(window.FilecheckStage);
					tag.onerror = () => { this._sceneViewer = null; reject(new Error('scene viewer failed to load')); };
					tag.src = `${this.ENDPOINTS.cdnBase}js/scene-viewer.js`;
					(document.head || document.body).appendChild(tag);
				}));
			}
			static webgl() {
				try {
					const canvas = document.createElement('canvas');
					return !!(canvas.getContext('webgl2') || canvas.getContext('webgl'));
				} catch (e) { return false; }
			}
			static async loadTag(url, attrs = {}) {
				return new Promise((resolve) => {
					var tag;
					if (url.endsWith('.css')) {
						tag = document.createElement('link');
						tag.rel = 'stylesheet';
						if (document.head) document.head.appendChild(tag);
						tag.href = url;
					} else if (url.endsWith('.js')) {
						tag = document.createElement('script');
						if (document.head) document.head.appendChild(tag)
						for (let attr in attrs) tag.setAttribute(attr, attrs[attr]);
						tag.src = url
					}
					tag.onload = resolve;
				})
			}
			static scrollTo(e, t, s) {
				if (s <= 0) return;
				let i = (t - e.scrollTop) / s * 10;
				setTimeout(() => {
					e.scrollTop = e.scrollTop + i,
					e.scrollTop !== t && this.scrollTo(e, t, s - 10)
				}, 10)
			}
			loadStyling() {
				const tag = document.createElement('link');
				tag.setAttribute('rel', 'stylesheet');
				tag.href = `${global.PrintAppClient.ENDPOINTS.cdnBase}css/style.css`;
				document?.head?.appendChild?.(tag);
			}
		}

		/* ------------------------------------------------------------------ */
		/* Print Options bridge                                                */
		/* ------------------------------------------------------------------ */

		/**
		 * Talks to the <print-configurator> widget when one is on the product
		 * page (docs/printapp-integration-v1.md in the product-options repo).
		 *
		 * The widget renders into a SHADOW ROOT, so the selector transport
		 * this client uses for themes cannot reach it: querySelector cannot
		 * see inside, there are no select/input/fieldset elements to find,
		 * and setting .value would not move Vue's state anyway. It exposes a
		 * versioned API on the element instead, and this class is the only
		 * place that speaks it.
		 *
		 * Everything degrades to nothing: no widget on the page means no
		 * bridge, and every existing selector-based connector keeps working
		 * exactly as before.
		 */
		global.PrintAppClient.OptionsBridge = class {
			static ELEMENT = 'print-configurator';
			/** Echo tag AND producer id AND the file record's `source`. */
			static SOURCE = 'printapp';
			static PREFIX = 'po:';
			/** Field types that are their own role (see the widget's field()). */
			static IMPLICIT_ROLES = ['quantity', 'dimensions', 'file'];
			/**
			 * Every unit the editor can report, in millimetres.
			 *
			 * `cUnit` is the design's own unit and falls back to "px", so px is
			 * not an edge case — it is the default for a design that never set
			 * one. px and pt assume the editor's configured 96 dpi.
			 */
			static UNITS_IN_MM = { mm: 1, cm: 10, in: 25.4, ft: 304.8, pt: 25.4 / 72, px: 25.4 / 96 };
			/** How long to wait for a widget that renders after we boot. */
			static DISCOVERY_MS = 10000;

			el = null;
			ready = false;
			/** The widget lists our designer among its artwork routes. */
			offersProducer = false;
			/** Our design currently fills the widget's artwork slot. */
			published = false;
			/** connectorId -> { selector, target, callbackEvent, callbackData } */
			bound = new Map();
			/** Registrations that arrived before the widget was ready. */
			pending = [];
			/** Kept so dispose() can take them off the widget again. */
			listeners = [];
			/** fieldId -> { w, h, unit }: the last size the editor sent per axis. */
			sentDims = new Map();

			constructor(client) {
				this.client = client;
			}

			get lang() {
				return this.client?.model?.env?.language || {};
			}

			/** This product has a design to offer — otherwise: no button. */
			get hasDesign() {
				const env = this.client?.model?.env || {};
				return Boolean(env.designId || env.designList?.length);
			}

			async start() {
				if (!window.customElements) return false;
				const el = await this.find();
				if (!el) return false;

				this.el = el;
				try {
					await window.customElements.whenDefined(global.PrintAppClient.OptionsBridge.ELEMENT);
				} catch (e) { return false; }

				//	`state` is non-null once the blueprint is parsed; before that we
				//	must wait for `ready` or every read comes back empty.
				if (el.state) this.onReady();
				else el.addEventListener('ready', () => this.onReady(), { once: true });
				return true;
			}

			/**
			 * The widget's own script may add the element after ours runs, so a
			 * single querySelector is not enough — watch briefly, then give up.
			 */
			find() {
				const name = global.PrintAppClient.OptionsBridge.ELEMENT;
				return new Promise(resolve => {
					const hit = () => document.querySelector(name);
					if (hit()) return resolve(hit());
					if (!window.MutationObserver) return resolve(null);

					const observer = new window.MutationObserver(() => {
						const found = hit();
						if (!found) return;
						observer.disconnect();
						clearTimeout(timer);
						resolve(found);
					});
					observer.observe(document.documentElement, { childList: true, subtree: true });
					const timer = setTimeout(() => {
						observer.disconnect();
						resolve(null);
					}, global.PrintAppClient.OptionsBridge.DISCOVERY_MS);
				});
			}

			onReady() {
				if (this.ready) return;
				this.ready = true;
				const Bridge = global.PrintAppClient.OptionsBridge;
				this.hiddenFields = this.el?.state?.hidden || [];

				//	A product personalised only after checkout offers no editor here
				if (this.hasDesign && this.client?.personaliseTiming?.() !== 'after_order' && typeof this.el.registerProducer === 'function') {
					this.offer();
					//	The widget only reports the customer's intent — opening the
					//	editor is ours to do.
					this.listen('producer', event => {
						if (event?.detail?.producer === Bridge.SOURCE) this.client.showApp();
					});
					this.offersProducer = true;
					this.client.setCommandPref?.();
				}

				//	One listener for every inbound connector: the widget emits a
				//	single `change` per state transition, tagged with its cause.
				this.listen('change', event => this.onWidgetChange(event));

				//	A design restored from the session (returning customer, or a
				//	cart edit) must price correctly before anyone touches anything.
				if (this.client?.model?.state?.mode === 'edit-project') this.publishDesign();

				this.applyForceCustomization();

				const queued = this.pending.splice(0);
				queued.forEach(data => this.hook(data));
			}

			/**
			 * (Re)register our producer with the label the client's mode
			 * calls for. Re-registering the same id replaces the entry, so
			 * this is safe to call whenever the mode moves: a design just
			 * saved offers "Resume", a design just removed offers
			 * "Personalise" again.
			 */
			offer() {
				const Bridge = global.PrintAppClient.OptionsBridge;
				if (!this.el || typeof this.el.registerProducer !== 'function') return;
				const resuming = this.client?.model?.state?.mode === 'edit-project';
				//	A Photo prints product is an upload of photos, not a design to
				//	personalise: "Customize your Design" reads wrong on it.
				const label = this.isPhotoPrints()
					? (resuming
						? (this.lang.photos_resume || 'Edit your prints')
						: (this.lang.photos_add || 'Add your photos'))
					: (resuming
						? (this.lang.resume || 'Resume Design')
						: (this.lang.customize || 'Personalise Design'));
				this.el.registerProducer(Bridge.SOURCE, {
					label,
					description: this.lang.customize_hint || undefined
				});
			}

			/** Subscribe to the widget, remembering how to unsubscribe. */
			listen(type, handler) {
				this.el.addEventListener(type, handler);
				this.listeners.push([type, handler]);
			}

			/**
			 * Let go of the widget completely.
			 *
			 * A destroyed client that is still listening is not harmless: it
			 * would re-open its own editor on the next `producer` click, and
			 * each of those opens grabs the page's scroll lock. One page that
			 * swaps products — a demo, a quick-view modal, a SPA storefront —
			 * accumulates one such ghost per swap.
			 */
			dispose() {
				for (const [type, handler] of this.listeners) {
					this.el?.removeEventListener(type, handler);
				}
				this.listeners = [];
				this.release();
				this.el?.unregisterProducer?.(global.PrintAppClient.OptionsBridge.SOURCE);
				this.offersProducer = false;
				this.published = false;
				this.bound.clear();
				this.pending = [];
				this.priceWatchers = [];
				this.lastPrice = undefined;
				this.items = null;
				this.records = null;
				this.summary = null;
				this.canvas = null;
				this.ready = false;
				this.el = null;
			}

			/* -------------------------------------------------------------- */
			/* Artwork slot                                                    */
			/* -------------------------------------------------------------- */

			/**
			 * Hand the finished design to the widget's artwork slot — the same
			 * slot an uploaded print file fills, because a job has one artwork
			 * and the customer either uploads or designs.
			 *
			 * This is the whole pricing integration: page count and canvas feed
			 * per-page and per-area rules with no arithmetic on our side.
			 */
			publishDesign() {
				if (!this.el || typeof this.el.setFile !== 'function') return;
				const Bridge = global.PrintAppClient.OptionsBridge;
				const session = this.client?.model?.session || {};
				const fileId = session.projectId || session.designId;
				if (!fileId) return;

				const record = {
					fileId,
					source: Bridge.SOURCE,
					//	What the editor called the order (Photo prints: "8 prints:
					//	8 × 6×4"), shown in the file field and on the cart line.
					//	Otherwise no English fallback: the configurator labels a
					//	nameless design itself, in the storefront's language ("Ihre
					//	Gestaltung" in a German shop). A language pack entry still
					//	wins over that.
					fileName: this.summary || this.lang.your_design || undefined
				};

				//	One preview per page, so the preview count IS the page count.
				//	(Artwork mode reports it outright.)
				const pages = session.pageCount ?? session.previews?.length;
				if (Number.isFinite(pages) && pages > 0) record.pages = pages;

				//	The billable canvas: this visit's save, else the remembered one
				//	(a reloaded or resumed page, before the editor saves again).
				//	`false`: this visit's save measured nothing printed (a printed-area
				//	design emptied again), so no canvas - not the remembered one.
				const canvas = this.canvas === false ? null
					: (this.canvas?.w && this.canvas?.h) ? this.canvas
					: (session.canvas?.w && session.canvas?.h) ? session.canvas : null;
				if (canvas) {
					record.canvas = { w: canvas.w, h: canvas.h, unit: canvas.unit || 'mm' };
					//	The separate prints (a printed-area connector's sides or elements),
					//	which Print Options' per-element rules price one by one.
					if (Array.isArray(canvas.elements) && canvas.elements.length) {
						record.canvas.elements = canvas.elements.slice(0, 500)
							.map((e) => ({ w: Number(e.w) || 0, h: Number(e.h) || 0 }));
					}
				}
				const items = this.items
					|| (Array.isArray(session.items) && session.items.length ? session.items : null);

				//	Provider extras live under `raw` — unknown top-level keys are
				//	stripped by the widget's FileMetadata contract.
				const previewUrl = session.previews?.[0]?.url;
				const raw = {};
				if (previewUrl) Object.assign(raw, { previewUrl, projectId: session.projectId });
				if (items) raw.items = items;
				if (this.records) raw.records = this.records;
				if (Object.keys(raw).length) record.raw = raw;

				this.el.setFile(record, { source: Bridge.SOURCE });
				this.published = true;
			}

			clearDesign() {
				this.published = false;
				this.summary = null;
				if (typeof this.el?.setFile !== 'function') return;
				this.el.setFile(null, { source: global.PrintAppClient.OptionsBridge.SOURCE });
			}

			hold(message) {
				const Bridge = global.PrintAppClient.OptionsBridge;
				this.el?.addHold?.(Bridge.SOURCE, { message, source: Bridge.SOURCE });
			}

			release() {
				const Bridge = global.PrintAppClient.OptionsBridge;
				this.el?.releaseHold?.(Bridge.SOURCE, { source: Bridge.SOURCE });
			}

			/**
			 * A resumed (edit-project) gang sheet priced by its length, with no
			 * length known on this page: not from this visit's save, not from
			 * the remembered one (another device, or a project saved before
			 * projects kept it). Without one the widget prices the floor.
			 */
			needsSavedLength() {
				const model = this.client?.model;
				if (model?.state?.mode !== 'edit-project') return false;
				if (this.canvas?.w && this.canvas?.h) return false;
				const session = model.session || {};
				if (session.canvas?.w && session.canvas?.h) return false;
				const env = model.env || {};
				const ids = [env.designId, ...(env.designList || []).map(d => d?.id ?? d)];
				return ids.some(id => typeof id === 'string' && id.startsWith('design_gang_'));
			}

			/** Does this product open a Photo prints design (prefix design_photo_)? */
			isPhotoPrints() {
				const env = this.client?.model?.env || {};
				const ids = [env.designId, ...(env.designList || []).map(d => d?.id ?? d)];
				return ids.some(id => typeof id === 'string' && id.startsWith('design_photo_'));
			}

			/**
			 * forceCustomization, expressed as a hold instead of hiding a button.
			 *
			 * The widget owns add-to-cart wherever it renders, and its own loader
			 * has already hidden the theme's button — so the DOM trick in
			 * handleCartBtn has nothing left to hide. A named hold gates the real
			 * CTA and composes with anyone else's (Filecheck's, say).
			 */
			applyForceCustomization() {
				if (!this.ready) return;
				//	A resumed gang sheet whose length this page doesn't know
				//	would price at the floor: hold until the editor saves it,
				//	whatever forceCustomization says.
				if (this.needsSavedLength()) {
					this.hold(this.lang.open_to_price || 'Open your design to update the price');
					return;
				}
				if (!this.client?.requiresDesign?.()) return;
				if (!this.hasDesign) return;
				//	MINI: a press on the cart button saves the design first.
				if (this.client.model.act.miniCart) return this.release();

				if (this.client.model.state.mode === 'new-project') {
					this.hold(this.lang.customize_required || this.lang.customize || 'Personalise your design to continue');
				} else {
					this.release();
				}
			}

			/* Lifecycle hooks, called by the client ------------------------- */

			onEditorOpened() {
				if (!this.ready || this.client?.model?.act?.miniCart) return;
				this.hold(this.lang.finish_design || 'Finish your design');
			}

			onDesignSaved(data) {
				if (!this.ready) return;
				//	Billable canvas from the save payload (gang sheets:
				//	film width x nested length). publishDesign forwards
				//	it to the widget as file.canvas for perLength /
				//	perArea pricing.
				if (data?.canvas?.w && data?.canvas?.h) {
					this.canvas = { w: data.canvas.w, h: data.canvas.h, unit: data.canvas.unit || 'mm' };
					if (Array.isArray(data.canvas.elements)) this.canvas.elements = data.canvas.elements;
				} else if (data?.canvas) {
					//	A measured design with nothing printed (an empty canvas): it
					//	prices as blank, not at an earlier save's size.
					this.canvas = false;
				}
				//	Transfers by size: the per-design breakdown (display /
				//	production ticket only - it rides record.raw, never priced).
				this.items = Array.isArray(data?.items) && data.items.length ? data.items : null;
				//	Mail merge: how many rows (copies) the job carries. The
				//	editor already set the quantity field to it when the rows
				//	and the quantity are linked; this is for display and the
				//	production ticket (record.raw), never priced.
				this.records = Number.isFinite(data?.records) && data.records > 0 ? data.records : null;
				//	A design type's own one-line description of the order.
				this.summary = typeof data?.summary === 'string' && data.summary.trim()
					? data.summary.trim().slice(0, 200) : null;
				this.publishDesign();
				this.release();
				this.applyForceCustomization();
			}

			onEditorClosed() {
				if (!this.ready) return;
				this.release();
				//	Closing without saving leaves forceCustomization to re-assert.
				this.applyForceCustomization();
			}

			onDesignCleared() {
				if (!this.ready) return;
				this.clearDesign();
				if (this.offersProducer) this.offer();
				this.applyForceCustomization();
			}

			/* -------------------------------------------------------------- */
			/* Connectors                                                      */
			/* -------------------------------------------------------------- */

			/** Does this connector target the widget rather than the theme? */
			static targets(selector) {
				return typeof selector === 'string' &&
						selector.indexOf(global.PrintAppClient.OptionsBridge.PREFIX) === 0;
			}

			/**
			 * Parse a widget target.
			 *
			 *   po:role/size        the field the merchant means by "size"
			 *   po:field/stock_id   an exact field id
			 *   po:quantity         shorthand (quantity | dimensions | file)
			 *   po:dimensions.w     one component of a dimensions field
			 *
			 * Roles exist because merchants name fields freely; addressing by
			 * role is what makes one connector work across every store.
			 */
			parse(selector) {
				const Bridge = global.PrintAppClient.OptionsBridge;
				let raw = selector.slice(Bridge.PREFIX.length),
					axis = null;

				const dot = raw.lastIndexOf('.');
				if (dot > -1 && ['w', 'h'].includes(raw.slice(dot + 1))) {
					axis = raw.slice(dot + 1);
					raw = raw.slice(0, dot);
				}

				const slash = raw.indexOf('/');
				return {
					kind: slash < 0 ? '' : raw.slice(0, slash),
					key: slash < 0 ? raw : raw.slice(slash + 1),
					axis
				};
			}

			fields() {
				const schema = this.el?.schema;
				if (!schema?.sections) return [];
				return schema.sections.reduce((all, section) => all.concat(section.fields || []), []);
			}

			resolve(selector) {
				const Bridge = global.PrintAppClient.OptionsBridge;
				const { kind, key, axis } = this.parse(selector);
				const list = this.fields();
				let field = null;

				if (kind === 'field') {
					field = list.find(f => f.id === key) || null;
				} else if (kind === 'role') {
					//	Role only — never fall through to an id, or a merchant who
					//	happens to name a field "size" silently steals the binding.
					field = list.find(f => f.role === key) ||
							list.find(f => Bridge.IMPLICIT_ROLES.includes(key) && f.type === key) ||
							null;
				} else {
					field = this.el?.field?.(key) || null;
				}
				return field ? { field, axis } : null;
			}

			/* Reading ------------------------------------------------------- */

			/** The widget's answer for a field, in the envelope the editor expects. */
			read(field, axis) {
				const state = this.el?.state;
				//	A field its conditions hide keeps its last answer, but that
				//	answer is not part of the order: read it as unanswered. A
				//	second print zone shown only for "2 positions" must not keep
				//	its page in the designer once the customer is back on one
				//	(aloyregalos.es, 2026-12-09). Older widgets don't report it.
				const value = state?.hidden?.includes(field.id) ? undefined : state?.selections?.[field.id];

				//	A count per option (a size run): what a quantity connector
				//	means is the job's total, not the map of counts per size.
				if (field.type === 'quantities') {
					return { value: this.el?.state?.quantity ?? 0, type: 'quantity' };
				}

				if (field.type === 'dimensions') {
					const dims = value && typeof value === 'object' ? value : {};
					return {
						value: axis ? dims[axis] : dims,
						unit: dims.unit,
						type: field.type
					};
				}

				if (Array.isArray(field.options)) {
					const selected = Array.isArray(value) ? value : [value];
					const index = field.options.findIndex(option => option.id === selected[0]);
					return {
						value: Array.isArray(value) ? value.join(',') : (value ?? ''),
						text: field.options[index]?.label,
						values: field.options.map(option => ({
							value: option.id,
							text: option.label,
							title: option.label,
							selected: selected.includes(option.id)
						})),
						selectedIndex: index,
						type: field.type
					};
				}

				return { value: value ?? '', type: field.type };
			}

			/**
			 * Register a connector against the widget. Called from hookElement,
			 * and queued if the blueprint has not finished loading.
			 */
			hook(data) {
				if (!this.ready) {
					this.pending.push(data);
					return;
				}
				if (data.selector === global.PrintAppClient.OptionsBridge.PREFIX + 'price') return this.hookPrice(data);
				const found = this.resolve(data.selector);
				if (!found) return;	//	merchant removed the field: stay quiet

				const id = data.callbackData?.connectorId || data.selector;
				this.bound.set(id, {
					selector: data.selector,
					fieldId: found.field.id,
					axis: found.axis,
					callbackEvent: data.callbackEvent,
					callbackData: data.callbackData
				});
				this.send(this.bound.get(id), 'init');
			}

			/**
			 * `po:price` - not a field but the widget's computed price. The
			 * editor's gang sheet summary shows it live (plan P6.7). Sent on
			 * init and whenever state.price.total changes; never fed back.
			 */
			hookPrice(data) {
				this.priceWatchers = this.priceWatchers || [];
				const id = data.callbackData?.connectorId || data.selector;
				this.priceWatchers = this.priceWatchers.filter(w => w.id !== id);
				this.priceWatchers.push({ id, selector: data.selector, callbackEvent: data.callbackEvent, callbackData: data.callbackData });
				this.lastPrice = undefined;
				this.notifyPrice('init');
			}

			notifyPrice(eventType) {
				if (!this.priceWatchers?.length) return;
				const price = this.el?.state?.price;
				if (!price) return;
				const key = `${price.total}|${price.currency}|${price.unavailable ? 1 : 0}`;
				if (eventType !== 'init' && key === this.lastPrice) return;
				this.lastPrice = key;
				for (const w of this.priceWatchers) {
					this.client.sendMsg(w.callbackEvent, {
						selector: w.selector,
						value: price.total,
						currency: price.currency,
						unavailable: price.unavailable === true,
						type: 'PRICE',
						event: eventType,
						callbackData: w.callbackData
					});
				}
			}

			send(entry, eventType) {
				const found = this.resolve(entry.selector);
				if (!found) return;
				if (eventType !== 'init') this.client.touchMini();
				this.client.sendMsg(entry.callbackEvent, {
					selector: entry.selector,
					...this.read(found.field, entry.axis),
					event: eventType,
					callbackData: entry.callbackData
				});
			}

			/**
			 * One widget event, fanned out to whichever connectors care.
			 *
			 * Echo suppression is exact here: the widget tags every event with
			 * the source of the write that caused it, so our own writes are
			 * identifiable without the timing guard the DOM path needs.
			 */
			onWidgetChange(event) {
				const detail = event?.detail;
				if (!detail) return;
				//	Price readback runs BEFORE echo suppression: a reprice caused
				//	by our own quantity/dimension write is exactly what the
				//	editor's summary is waiting for.
				this.notifyPrice('change');
				const changed = detail.changed || [];
				//	A field turned on or off by its conditions reads differently
				//	(see read) even though its stored answer did not move. Kept
				//	current through our own writes too.
				const before = this.hiddenFields || [];
				const after = Array.isArray(detail.hidden) ? detail.hidden : [];
				this.hiddenFields = after;
				const flipped = id => changed.includes('hidden') && before.includes(id) !== after.includes(id);
				if (detail.source === global.PrintAppClient.OptionsBridge.SOURCE) return;

				//	The artwork card's Remove: the widget emptied the slot we
				//	filled, and nothing told us — the client stayed in
				//	edit-project with the old session, so the next click
				//	reopened the removed design and the forceCustomization
				//	hold never came back (sonnentinte.de, 2026-09-17). The
				//	widget never emits a spurious file change (its snapshot
				//	is primed before `ready`), so a change that empties the
				//	slot we published IS a removal: clear exactly as our own
				//	Clear button does, which also lets the framework forget
				//	the stored project.
				//	A widget that reports each field's own file (`files`) can hold a
				//	thesis PDF AND our cover on one product, and the priced `file` is
				//	then the PDF: removing it, or Filecheck resetting its intake, must
				//	not clear the cover. Only our own record leaving is a removal.
				//	Older widgets have one slot, so its emptying still is.
				const SOURCE = global.PrintAppClient.OptionsBridge.SOURCE;
				const perField = detail.files && typeof detail.files === 'object';
				const moved = changed.includes(perField ? 'files' : 'file');
				const ours = perField
					? Object.values(detail.files).some(record => record?.source === SOURCE)
					: !!detail.file;
				if (this.published && moved && !ours) {
					this.published = false;
					this.client.clearDesign();
					return;
				}
				this.bound.forEach(entry => {
					if (!changed.includes(`selections.${entry.fieldId}`) && !flipped(entry.fieldId)) return;
					this.send(entry, 'change');
				});
			}

			/* Writing ------------------------------------------------------- */

			/** { count: n } (pageCount's shape) -> n; anything else unchanged. */
			static unwrapValue(value) {
				if (value && typeof value === 'object' && !Array.isArray(value) && 'count' in value) return value.count;
				return value;
			}

			static convert(value, from, to) {
				const table = global.PrintAppClient.OptionsBridge.UNITS_IN_MM;
				if (!from || !to || from === to || !table[from] || !table[to]) return value;
				return Math.round((value * table[from] / table[to]) * 100) / 100;
			}

			/**
			 * The editor changed something; put it into the widget as if the
			 * customer had chosen it — same validation, same repricing path.
			 */
			update(data) {
				if (!this.ready || typeof this.el?.setSelection !== 'function') return;
				const Bridge = global.PrintAppClient.OptionsBridge;
				if (data.selector === Bridge.PREFIX + 'page-size') return this.updateSize(data);
				const found = this.resolve(data.selector);
				if (!found) return;

				const { field, axis } = found;
				const write = value => this.el.setSelection(field.id, value, { source: Bridge.SOURCE });

				switch (field.type) {
					case 'dimensions': {
						const number = Number(data.value);
						if (!Number.isFinite(number)) return;
						const current = this.el.state?.selections?.[field.id] || {};
						//	The editor speaks its own display unit. When it says so we
						//	convert; when it does not, the value belongs to whatever
						//	unit the customer is currently looking at.
						const unit = current.unit || field.defaultUnit || 'mm';
						const next = data.unit ? Bridge.convert(number, data.unit, unit) : number;
						if (!axis) return;
						//	The editor sends one axis per message, and the widget refuses
						//	a size with a side missing — so an empty field (no default
						//	size) took neither half. The other side comes from the widget
						//	when it has one, else from what the editor last sent for it.
						const other = axis === 'w' ? 'h' : 'w';
						const sent = this.sentDims.get(field.id) || {};
						this.sentDims.set(field.id, { ...sent, [axis]: next, unit });
						const otherValue = Number.isFinite(current[other]) ? current[other]
								: Number.isFinite(sent[other]) ? Bridge.convert(sent[other], sent.unit, unit)
								: null;
						if (otherValue === null) return;
						write({ [axis]: next, [other]: otherValue, unit });
						return;
					}
					case 'quantity':
					case 'number': {
						const number = Number(data.value);
						if (Number.isFinite(number)) write(number);
						return;
					}
					case 'text':
						write(String(data.value ?? ''));
						return;
					case 'select-many': {
						const list = Array.isArray(data.value)
							? data.value
							: String(data.value ?? '').split(',').map(v => v.trim()).filter(Boolean);
						write(list.map(v => this.choiceId(field, v)).filter(Boolean));
						return;
					}
					case 'select-one': {
						const id = this.choiceId(field, data.value);
						if (id) write(id);
						return;
					}
					case 'quantities':
						//	A total cannot say which sizes changed: the customer
						//	sets the counts (the mail-merge quantity link included).
						return;
					default:
						//	file fields are answered by producers, never written to.
						return;
				}
			}

			/**
			 * The design's own size, both sides at once (`po:page-size`): a sticker
			 * is saved at the size of its artwork, so 3 x 3 becomes 3 x 2. The size
			 * choice that is exactly that size, else the custom size with these
			 * numbers. A size list keeps its dimensions field hidden behind one of
			 * its choices ("Custom"), so that choice is made first.
			 */
			updateSize(data) {
				const Bridge = global.PrintAppClient.OptionsBridge;
				const w = Number(data.value?.w), h = Number(data.value?.h);
				if (!(w > 0) || !(h > 0)) return;
				const write = (field, value) => this.el.setSelection(field.id, value, { source: Bridge.SOURCE });
				const answer = field => this.el.state?.selections?.[field.id];
				const list = this.fields();
				const dims = list.find(f => f.type === 'dimensions');
				const sizes = list.find(f => f.role === 'size' && Array.isArray(f.options));
				const unit = (dims && (answer(dims)?.unit || dims.defaultUnit)) || data.unit;
				const width = Bridge.convert(w, data.unit, unit), height = Bridge.convert(h, data.unit, unit);

				const same = (sizes?.options || []).find(option => {
					const size = Bridge.sizeOf(option.label) || Bridge.sizeOf(option.id);
					return size && Math.abs(size.w - width) < 0.02 && Math.abs(size.h - height) < 0.02;
				});
				if (same) return write(sizes, same.id);
				if (!dims) return;

				if (sizes) {
					const custom = Bridge.choiceShowing(dims, sizes);
					if (custom && answer(sizes) !== custom) write(sizes, custom);
				}
				//	A sticker trimmed below the smallest size sold is priced at that size.
				const held = (side, min, max) => Math.min(Number(max) || Infinity, Math.max(Number(min) || 0, side));
				write(dims, { w: held(width, dims.minW, dims.maxW), h: held(height, dims.minH, dims.maxH), unit });
			}

			/** The size a choice is named after ("3 x 2 in", "3x2"), or null. */
			static sizeOf(text) {
				const found = /(\d+(?:[.,]\d+)?)\s*(?:["″'′]|in|cm|mm|ft)?\s*[x×]\s*(\d+(?:[.,]\d+)?)/i.exec(String(text ?? ''));
				return found ? { w: Number(found[1].replace(',', '.')), h: Number(found[2].replace(',', '.')) } : null;
			}

			/** The choice of `sizes` that shows the `dims` field, or null. */
			static choiceShowing(dims, sizes) {
				const rules = rule => Array.isArray(rule) ? rule.flatMap(rules)
					: !rule || typeof rule !== 'object' ? []
					: rule.ref ? [rule] : [...rules(rule.all), ...rules(rule.any)];
				const rule = rules(dims.visibleWhen).find(r => r.ref === sizes.id && ['eq', 'in'].includes(r.op));
				const wanted = [].concat(rule?.value ?? [])[0];
				return sizes.options.find(option => option.id === wanted)?.id ?? null;
			}

			/** Accept a choice id or its visible label — merchants map by both. */
			choiceId(field, value) {
				const wanted = String(value ?? '').trim();
				if (!wanted) return null;
				const options = field.options || [];
				const byId = options.find(option => option.id === wanted);
				if (byId) return byId.id;
				const lower = wanted.toLowerCase();
				return options.find(option => String(option.label ?? '').toLowerCase() === lower)?.id ?? null;
			}
		};
	}

})(typeof window !== 'undefined' ? window : global);