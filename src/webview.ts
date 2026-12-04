import {
	BeforeSendResponse,
	BrowserWindow,
	OnBeforeSendHeadersListenerDetails,
	ipcMain,
} from "electron"
import type {
	LoginCookieField,
	LoginCookieFieldSource,
	LoginCookieFieldSourceCookie,
	LoginCookieFieldSourceLocalStorage,
	LoginCookieFieldSourceRedirect,
	LoginCookieFieldSourceRequest,
	LoginCookieOutput,
	LoginCookiesParams,
} from "./types/loginstep"

ipcMain.handle("mautrix:open-webview", (event, args: LoginCookiesParams) => {
	console.log("Received open webview request from", event.senderFrame?.url)
	const parent = BrowserWindow.fromWebContents(event.sender)
	if (!parent) {
		throw new Error("No parent window found")
	}
	return new Promise<{ cookies: LoginCookieOutput | null }>((resolve, reject) => {
		try {
			openWebview(args, parent, resolve, reject)
		} catch (err) {
			reject(err)
		}
	})
})

ipcMain.handle("mautrix:close-webview", () => {
	closeWebview()
})

interface fieldWithSource<T extends LoginCookieFieldSource> {
	field: LoginCookieField
	source: T
}

interface requestFieldList<T extends LoginCookieFieldSource = LoginCookieFieldSourceRequest> {
	pattern: RegExp
	fields: fieldWithSource<T>[]
}

type onBeforeSendHeaders = (
	details: OnBeforeSendHeadersListenerDetails,
	callback: (params: BeforeSendResponse) => void,
) => void

type parsedRequestBody = { [key: string]: unknown }

const contentDispositionPattern = /Content-Disposition: form-data; name="(.+)"/

function parseMultipart(data: string, boundary: string): parsedRequestBody {
	const parts = data.split(`--${boundary}`)
	const output: parsedRequestBody = {}
	for (const part of parts) {
		if (!part) {
			continue
		} else if (part.trim() === "--") {
			break
		}
		const [headers, ...data] = part.split("\r\n\r\n")
		const name = headers.match(contentDispositionPattern)?.[1]
		if (name) {
			output[name] = data.join("\r\n").slice(0, -2)
		}
	}
	return output
}

function parseRequestBody(details: OnBeforeSendHeadersListenerDetails): parsedRequestBody | null {
	if (
		details.resourceType !== "xhr" ||
		details.method === "GET" ||
		details.method === "HEAD"
	) {
		return null
	}
	const contentType = details.requestHeaders["Content-Type"].split(";")[0]
	if (
		contentType !== "application/json" &&
		contentType !== "application/x-www-form-urlencoded" &&
		contentType !== "multipart/form-data"
	) {
		return null
	}
	const body = details.uploadData?.find((data) => data.bytes)
	if (!body) {
		return null
	}
	const bodyString = Buffer.from(body.bytes).toString("utf8")
	if (contentType === "application/json") {
		return JSON.parse(bodyString)
	} else if (contentType === "application/x-www-form-urlencoded") {
		return Object.fromEntries(new URLSearchParams(bodyString))
	} else if (contentType === "multipart/form-data") {
		const boundary = details.requestHeaders["Content-Type"].split("; boundary=")[1]
		return parseMultipart(bodyString, boundary)
	} else {
		return null
	}
}

interface parsedLoginCookiesParams {
	requiredFields: string[]
	cookiesByDomain: Map<string, fieldWithSource<LoginCookieFieldSourceCookie>[]>
	localStorageKeys: fieldWithSource<LoginCookieFieldSourceLocalStorage>[]
	requestKeysByPattern: Map<string, requestFieldList>
	redirectURLsByPattern: Map<string, requestFieldList<LoginCookieFieldSourceRedirect>>
}

function parseLoginCookiesParams(args: LoginCookiesParams): parsedLoginCookiesParams {
	const requiredFields: string[] = []
	const cookiesByDomain: Map<string, fieldWithSource<LoginCookieFieldSourceCookie>[]> = new Map()
	const localStorageKeys: fieldWithSource<LoginCookieFieldSourceLocalStorage>[] = []
	const requestKeysByPattern: Map<string, requestFieldList> = new Map()
	const redirectURLsByPattern: Map<string, requestFieldList<LoginCookieFieldSourceRedirect>> = new Map()
	for (const field of args.fields) {
		if (field.required) {
			requiredFields.push(field.id)
		}
		let hasAnySupported = false
		for (const source of field.sources) {
			switch (source.type) {
			case "cookie":
				if (!cookiesByDomain.has(source.cookie_domain)) {
					cookiesByDomain.set(source.cookie_domain, [])
				}
				cookiesByDomain.get(source.cookie_domain)!.push({ field, source })
				break
			case "local_storage":
				localStorageKeys.push({ field, source })
				break
			case "request_header":
			case "request_body":
			case "redirect_url": {
				const map = source.type === "redirect_url"
					? redirectURLsByPattern : requestKeysByPattern
				if (!map.has(source.request_url_regex)) {
					map.set(source.request_url_regex, {
						pattern: new RegExp(source.request_url_regex),
						fields: [],
					})
				}
				map.get(source.request_url_regex)!.fields.push({ field, source })
				break
			}
			case "special":
				continue
			default:
				continue
			}
			hasAnySupported = true
		}
		if (!hasAnySupported) {
			throw new Error(`No supported sources for field ${field.id}`)
		}
	}
	return { requiredFields, cookiesByDomain, localStorageKeys, requestKeysByPattern, redirectURLsByPattern }
}

function makeCookieWatcher(
	cookiesByDomain: Map<string, fieldWithSource<LoginCookieFieldSourceCookie>[]>,
	webview: BrowserWindow,
	output: LoginCookieOutput,
	checkIfAllFieldsPresent: () => void,
): (() => Promise<void>) | null {
	if (!cookiesByDomain.size) {
		return null
	}
	return async () => {
		let foundAny = false
		for (const [domain, fields] of cookiesByDomain) {
			const cookies = await webview.webContents.session.cookies.get({ domain })
			for (const { field, source } of fields) {
				const cookie = cookies.find(({ name }) => name === source.name)
				if (cookie) {
					foundAny = true
					output[field.id] = decodeURIComponent(cookie.value)
				}
			}
		}
		if (foundAny) {
			checkIfAllFieldsPresent()
		}
	}
}

function makeRequestWatcher(
	requestKeysByPattern: Map<string, requestFieldList>,
	output: LoginCookieOutput,
	checkIfAllFieldsPresent: () => void,
): onBeforeSendHeaders | null {
	if (!requestKeysByPattern.size) {
		return null
	}
	return (details, callback) => {
		let headers: Map<string, string> | undefined
		let parsedRequestBody: parsedRequestBody | undefined | null
		const getRequestBody = () => {
			if (parsedRequestBody === undefined) {
				parsedRequestBody = parseRequestBody(details)
			}
			return parsedRequestBody
		}
		let foundAny = false
		for (const fieldList of requestKeysByPattern.values()) {
			if (!fieldList.pattern.test(details.url)) {
				continue
			}
			for (const { field, source } of fieldList.fields) {
				if (source.type == "request_header") {
					headers ??= new Map(Object.entries(details.requestHeaders ?? {}).map(
						([name, value]) => [name.toLowerCase(), value],
					))
					const value = headers.get(source.name.toLowerCase())
					if (value !== undefined) {
						output[field.id] = value
						foundAny = true
					}
				} else if (source.type == "request_body") {
					const value = getRequestBody()?.[source.name]
					if (value) {
						switch (typeof value) {
						case "string":
							output[field.id] = value
							break
						case "number":
							output[field.id] = value.toString()
							break
						case "boolean":
							output[field.id] = value ? "true" : "false"
							break
						case "undefined":
						default:
							continue
						}
						foundAny = true
					}
				}
			}
		}
		callback({})
		if (foundAny) {
			checkIfAllFieldsPresent()
		}
	}
}

function makeLocalStorageWatcher(
	localStorageKeys: fieldWithSource<LoginCookieFieldSourceLocalStorage>[],
	webview: BrowserWindow,
	output: LoginCookieOutput,
	checkIfAllFieldsPresent: () => void,
): (() => void) | null {
	if (!localStorageKeys.length) {
		return null
	}
	// NOTE: This function is stringified and executed inside the webview
	const watcher = (watchKeys: { [outputKey: string]: string }) => {
		return new Promise(resolve => {
			const output: {
				[key: string]: string | null
			} = Object.fromEntries(Object.keys(watchKeys).map(key => [key, null]))
			const origSetItem = window.localStorage.setItem.bind(localStorage)
			let checkInterval: number | undefined = undefined

			function lookForKeys() {
				let foundAll = true
				for (const [outputKey, localStorageKey] of Object.entries(watchKeys)) {
					output[outputKey] = localStorage.getItem(localStorageKey)
					if (!output[outputKey]) {
						foundAll = false
					}
				}
				if (foundAll) {
					if (checkInterval !== undefined) {
						window.clearInterval(checkInterval)
					}
					window.localStorage.setItem = origSetItem
					resolve(output)
				}
			}

			checkInterval = window.setInterval(lookForKeys, 3000)
			window.localStorage.setItem = (key: string, ...rest) => {
				if (key in watchKeys) {
					lookForKeys()
				}
				origSetItem.apply(localStorage, [key, ...rest])
			}
		})
	}
	const watchKeys = JSON.stringify(Object.fromEntries(localStorageKeys.map(({
		field,
		source,
	}) => [field.id, source.name])))
	return () => {
		webview.webContents
			.executeJavaScript(`(${watcher.toString()})(${watchKeys})`)
			.then((result) => {
				removeExtraPromiseFields(result)
				console.log("Local storage extract script returned")
				Object.assign(output, result)
				checkIfAllFieldsPresent()
			})
	}
}

let currentWebview: BrowserWindow | null = null

function closeWebview() {
	console.log("Closing webview by request")
	currentWebview?.destroy()
}

const extraPromiseFields = new Set([
	"_bitField",
	"_fulfillmentHandler0",
	"_rejectionHandler0",
	"_promise0",
	"_receiver0",
	"_settledValue",
])

function removeExtraPromiseFields(obj: Record<string, unknown>) {
	for (const key of Object.keys(obj)) {
		if (extraPromiseFields.has(key)) {
			delete obj[key]
		}
	}
}

const persistentPartition = "persist:mautrix-webview-debug"

async function registerInitJS(webview: BrowserWindow, initJS?: string) {
	if (!initJS) {
		return
	}
	webview.webContents.debugger.attach()
	await webview.webContents.debugger.sendCommand("Page.addScriptToEvaluateOnNewDocument", {
		source: initJS,
	})
}

function openWebview(
	args: LoginCookiesParams,
	parent: BrowserWindow,
	resolve: (output: { cookies: LoginCookieOutput | null }) => void,
	reject: (err: Error) => void,
) {
	const {
		requiredFields,
		cookiesByDomain,
		requestKeysByPattern,
		redirectURLsByPattern,
		localStorageKeys,
	} = parseLoginCookiesParams(args)

	const waitForURL = args.wait_for_url_pattern ? new RegExp(args.wait_for_url_pattern) : null
	const partition = process.env.MAUTRIX_PERSISTENT_AUTH_WEBVIEW ? persistentPartition : Math.random().toString()
	if (partition === persistentPartition) {
		console.info("Using persistent partition for webview")
	}
	const webview = new BrowserWindow({
		parent,
		// macOS modal children are sheets without a close button.
		modal: process.platform !== "darwin",
		autoHideMenuBar: true,
		icon: "icon.png",
		webPreferences: {
			sandbox: true,
			partition,
		},
	})
	if (currentWebview) {
		console.warn("Closing previous webview")
		currentWebview.destroy()
	}
	currentWebview = webview
	const output: LoginCookieOutput = {}
	let resolved = false
	const checkIfAllFieldsPresent = () => {
		if (resolved || (waitForURL && !waitForURL.test(webview.webContents.getURL()))) {
			return
		}
		for (const field of requiredFields) {
			if (!(field in output)) {
				console.log("Still missing", field)
				return
			}
		}
		console.log("All fields found, resolving webview")
		resolved = true
		webview.close()
		resolve({ cookies: output })
	}
	const closeOnError = (err: Error) => {
		if (!resolved) {
			resolved = true
			webview.destroy()
			reject(err)
		}
	}

	const requestWatcher = makeRequestWatcher(
		requestKeysByPattern, output, checkIfAllFieldsPresent,
	)
	if (requestWatcher) {
		webview.webContents.session.webRequest.onBeforeSendHeaders(requestWatcher)
	}

	if (waitForURL) {
		webview.webContents.on("did-navigate", checkIfAllFieldsPresent)
		webview.webContents.on("did-navigate-in-page", (_event, _url, isMainFrame) => {
			if (isMainFrame) {
				checkIfAllFieldsPresent()
			}
		})
	}

	const cookieWatcher = makeCookieWatcher(
		cookiesByDomain, webview, output, checkIfAllFieldsPresent,
	)
	if (cookieWatcher) {
		webview.webContents.on("did-finish-load", cookieWatcher)
		webview.webContents.on("did-navigate-in-page", cookieWatcher)
	}

	const registerLocalStorageWatcher = makeLocalStorageWatcher(
		localStorageKeys, webview, output, checkIfAllFieldsPresent,
	)
	if (registerLocalStorageWatcher) {
		webview.webContents.on("did-finish-load", registerLocalStorageWatcher)
		// webview.webContents.on("did-navigate-in-page", registerLocalStorageWatcher)
	}

	if (args.extract_js) {
		const registerSpecialExtractJS = () => {
			webview.webContents.executeJavaScript(args.extract_js!).then((result) => {
				removeExtraPromiseFields(result)
				console.log("Special extract JS script returned")
				Object.assign(output, result)
				checkIfAllFieldsPresent()
			}, err => {
				console.error("Failed to execute extract_js", err)
				closeOnError(err)
			})
		}
		webview.webContents.on("did-finish-load", registerSpecialExtractJS)
	}

	webview.on("closed", () => {
		if (currentWebview === webview) {
			currentWebview = null
		}
		console.log("Webview closed")
		if (!resolved) {
			resolved = true
			resolve({ cookies: null })
		}
	})

	if (process.platform === "darwin") {
		webview.webContents.on("before-input-event", (event, input) => {
			if (
				input.type === "keyDown" && input.meta && !input.shift
				&& !input.alt && !input.control && input.key.toLowerCase() === "w"
			) {
				event.preventDefault()
				webview.destroy()
			}
		})
	}

	webview.webContents.setWindowOpenHandler((details) => {
		console.log("Overriding window open", details.url, "with a redirect")
		webview.webContents.executeJavaScript(`window.location = ${JSON.stringify(details.url)}`)
		return { action: "deny" }
	})
	webview.webContents.on("will-navigate", (evt, url) => {
		for (const fieldList of redirectURLsByPattern.values()) {
			if (fieldList.pattern.test(url)) {
				for (const { field, source } of fieldList.fields) {
					if (field.id) {
						output[field.id] = url
					}
					if (source.suppress_redirect) {
						console.log("Suppressing redirect to", url.slice(0, url.indexOf(":")))
						evt.preventDefault()
					}
				}
			}
		}

		// TODO remove this after mautrix-slack uses suppress_redirect
		if (url.startsWith("slack://")) {
			console.log("Preventing slack:// navigation")
			evt.preventDefault()
		}
	})

	if (args.user_agent) {
		webview.webContents.setUserAgent(args.user_agent)
	}
	registerInitJS(webview, args.init_js)
		.then(() => webview.loadURL(args.url, { userAgent: args.user_agent }))
		.then(
			() => {
				console.log("Webview for", args.url, "loaded")
			},
			err => {
				console.error("Failed to load webview for", args.url, err)
				closeOnError(err)
			},
		)
}
