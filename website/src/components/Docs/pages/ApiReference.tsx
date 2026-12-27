import CodeBlock from '../../CodeBlock';
import Prose from '../Prose';

// Deep-links a section to the matching axis of the "Choosing the right API" guide, so a reader unsure which export to
// use lands on the decision (and the common wrong choice) rather than guessing from the signature.
const GuideLink = ({ anchor, label }: { anchor: string; label: string }) => (
  <p className="text-sm text-zinc-500">
    Which one should I use? → <a href={`#/docs/choosing?anchor=${anchor}`}>Choosing the right API: {label}</a>
  </p>
);

const ApiReference = () => (
  <Prose>
    <p>
      Every public export of <code>@plitzi/nexus</code>, grouped by area. Types are written in TypeScript shorthand;
      <code>P</code> is a dot-path of <code>T</code> and <code>PathValue&lt;T, P&gt;</code> is the value at that path.
    </p>

    <div className="not-prose mb-6 flex gap-2">
      <a
        href="#/docs/api?anchor=basic"
        className="rounded-lg bg-brand-600/10 px-4 py-2 text-sm font-medium text-brand-400 transition hover:bg-brand-600/20"
      >
        ← Basic
      </a>
      <a
        href="#/docs/api?anchor=advanced"
        className="rounded-lg bg-ink-800 px-4 py-2 text-sm font-medium text-zinc-300 transition hover:bg-ink-700"
      >
        Advanced Cases →
      </a>
    </div>

    <h2 id="basic">Basic</h2>
    <p className="text-sm text-zinc-500 -mt-4 mb-6">
      The core APIs you'll use every day. Everything else builds on these.
    </p>

    <h2 id="create-store">createStore</h2>
    <CodeBlock
      code={`createStore<T>(
  initial: Partial<T> | ((set, get) => Partial<T>),
  options?: { parent?: StoreApi<T>; middlewares?: StoreMiddleware<T>[] }
): StoreApi<T>`}
    />
    <p>
      Creates a store. Pass an initial object or an initializer <code>(set, get) =&gt; state</code>. <code>parent</code>{' '}
      makes a scoped store (reads fall through, writes target the owner); <code>middlewares</code> attaches logger /
      persist / history / your own.
    </p>

    <h3 id="store-api">StoreApi&lt;T&gt;</h3>
    <table>
      <thead>
        <tr>
          <th>Member</th>
          <th>Signature</th>
          <th>Notes</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td>
            <code>getState</code>
          </td>
          <td>
            <code>() =&gt; T</code>
          </td>
          <td>The full merged state (immutable snapshot).</td>
        </tr>
        <tr>
          <td>
            <code>getPath</code>
          </td>
          <td>
            <code>(p: P) =&gt; PathValue&lt;T, P&gt;</code>
          </td>
          <td>Resolves one path through the scope chain, no full merge.</td>
        </tr>
        <tr>
          <td>
            <code>setState</code>
          </td>
          <td>
            <code>(p, value | (prev =&gt; value), opts?) =&gt; void</code>
          </td>
          <td>
            Write a path. <code>setState(undefined, partial)</code> merges the whole state. Options:{' '}
            <code>&#123; canPropagate?, unmount?, raw?, ttl? &#125;</code> — see{' '}
            <a href="#/docs/api?anchor=write-options">write options</a>.
          </td>
        </tr>
        <tr>
          <td>
            <code>withBase</code>
          </td>
          <td>
            <code>(base: P) =&gt; BoundStore&lt;PathValue&lt;T, P&gt;&gt;</code>
          </td>
          <td>
            An imperative view bound to <code>base</code> — reads/writes/subscriptions are prefixed with it. See{' '}
            <a href="#/docs/api?anchor=with-base">withBase</a>.
          </td>
        </tr>
        <tr>
          <td>
            <code>batch</code>
          </td>
          <td>
            <code>(fn) =&gt; R</code>
          </td>
          <td>Coalesce many writes into one wake pass. Nestable.</td>
        </tr>
        <tr>
          <td>
            <code>subscribe</code>
          </td>
          <td>
            <code>(listener) =&gt; () =&gt; void</code>
          </td>
          <td>Fires on every change. Returns an unsubscribe.</td>
        </tr>
        <tr>
          <td>
            <code>subscribePath</code>
          </td>
          <td>
            <code>(p, listener) =&gt; () =&gt; void</code>
          </td>
          <td>Fires only when that path’s value changes.</td>
        </tr>
        <tr>
          <td>
            <code>subscribeChange</code>
          </td>
          <td>
            <code>(listener) =&gt; () =&gt; void</code>
          </td>
          <td>
            Observe committed <code>&#123; path, prev, next &#125;</code>. The substrate middlewares ride.
          </td>
        </tr>
        <tr>
          <td>
            <code>isStale</code> · <code>getFreshness</code>
          </td>
          <td>
            <code>(p) =&gt; boolean</code> · <code>(p) =&gt; PathFreshness | undefined</code>
          </td>
          <td>
            Whether a path is still current by the <code>ttl</code> it was written with — see{' '}
            <a href="#/docs/api?anchor=ttl">freshness</a>.
          </td>
        </tr>
        <tr>
          <td>
            <code>expire</code>
          </td>
          <td>
            <code>(p?) =&gt; string[]</code>
          </td>
          <td>Mark a path (or everything) stale now, without touching values. Returns the expired paths.</td>
        </tr>
        <tr>
          <td>
            <code>watchFreshness</code> · <code>getFreshnessRecords</code>
          </td>
          <td>
            <code>([p], listener) =&gt; () =&gt; void</code> · <code>() =&gt; Record&lt;string, PathFreshness&gt;</code>
          </td>
          <td>
            Hear a path being recorded, expired, running out or dropped; list this scope&apos;s records.
          </td>
        </tr>
        <tr>
          <td>
            <code>destroy</code>
          </td>
          <td>
            <code>() =&gt; void</code>
          </td>
          <td>Detach a scoped store from its parent and clear listeners.</td>
        </tr>
      </tbody>
    </table>

    <h2 id="with-base">withBase</h2>
    <p>
      When you read, write and subscribe under one path repeatedly, <code>withBase</code> projects an imperative view
      bound to that base. Every member is transparently prefixed, so call sites concatenate nothing and the boilerplate{' '}
      <code>{'`${base}.${key}`'}</code> disappears. The base type is taken <code>NonNullable</code>, so the updater form{' '}
      (<code>prev =&gt; next</code>) type-checks even when the base path is optional in the parent state — no cast needed.
    </p>
    <CodeBlock
      code={`const runtime = store.withBase('runtime.state');

runtime.getState();              // → value at runtime.state
runtime.getState({});            // → that value, or {} when undefined (no trailing ?? {})
runtime.getPath('user.name');    // → runtime.state.user.name
runtime.getPath('count', 0);     // → that value, or 0 when undefined

runtime.setState(undefined, v);  // replace runtime.state (value or prev => next)
runtime.setState('count', 1);    // write runtime.state.count

const off = runtime.subscribe(fn);          // any change under runtime.state
const off2 = runtime.subscribePath('count', fn); // only runtime.state.count`}
    />
    <p>
      Both <code>getState</code> and <code>getPath</code> accept an optional <code>defaultValue</code> returned when the
      read resolves to <code>undefined</code> — sparing the trailing <code>?? fallback</code>. The same base-path
      projection powers the <code>basePath</code> argument of <code>useStoreGetter</code> / <code>useStoreSetter</code>.
    </p>

    <h2 id="create-store-hook">createStoreHook</h2>
    <GuideLink anchor="reading" label="Reading state" />
    <p>Binds your state type once and returns the four typed hooks. Call it at module level and export the result.</p>
    <CodeBlock
      code={`const { useStore, useStoreSync, useStoreGetter, useStoreSetter } =
  createStoreHook<T>();`}
    />

    <h3 id="use-store">useStore</h3>
    <CodeBlock
      code={`// Single path → [value, setValue]
const [name, setName] = useStore('user.name');

// Multi-path → [values, ...setters]
const [[name, count], setName, setCount] = useStore(['user.name', 'count']);

// Dynamic path from current state
const [v] = useStore(s => \`style.\${s.mode}\` as PathOf<State>);

// Transformer (memoized); fallback via a destructuring default
const [upper] = useStore('user.name', { transformer: v => v.toUpperCase() });
const [el = {}] = useStore(\`items.\${id}\` as PathOf<State>);

// Every setter takes the write options as a 2nd argument
setName(prev => \`\${prev}!\`);            // updater form
setName(handleSave, { raw: true });     // STORE a function

// No path → the setter writes the whole state (value or prev => next)
const [state, setState] = useStore();`}
    />

    <h3 id="use-store-sync">useStoreSync · useStoreGetter · useStoreSetter</h3>
    <table>
      <thead>
        <tr>
          <th>Hook</th>
          <th>Purpose</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td>
            <code>useStoreSync(path, value, opts?)</code>
          </td>
          <td>
            Push an external value (props) INTO the store. Write-only, no subscription. Add{' '}
            <code>&#123; raw: true &#125;</code> to mirror a <em>callback</em> prop.
          </td>
        </tr>
        <tr>
          <td>
            <code>useStoreGetter(basePath?, opts?)</code>
          </td>
          <td>A stable getter that reads current values at call time — never triggers a re-render.</td>
        </tr>
        <tr>
          <td>
            <code>useStoreSetter(basePath?, opts?)</code>
          </td>
          <td>
            A stable setter — write without subscribing (no re-render on change). Takes the same write options as{' '}
            <code>setState</code>.
          </td>
        </tr>
        <tr>
          <td>
            <code>useStoreById(id?)</code>
          </td>
          <td>
            Get a named ancestor store’s <code>StoreApi</code> by <code>id</code> (reachable across disconnected
            providers). See <em>Named stores</em> below.
          </td>
        </tr>
      </tbody>
    </table>
    <p>
      Every reactive/imperative hook also accepts <code>{'{ store }'}</code> or <code>{'{ storeId }'}</code> in its
      options to target a specific store instead of the nearest provider — see <em>Named stores</em>.
    </p>

    <h2 id="store-provider">StoreProvider</h2>
    <CodeBlock
      code={`<StoreProvider value={initial}>...</StoreProvider>          // create a store
<StoreProvider store={existingStore}>...</StoreProvider>     // provide one
<StoreProvider id="root" value={initial}>...</StoreProvider>  // name it (reach by id)
<StoreProvider path="schema" value={slice}>...</StoreProvider> // sync a sub-path from props
<StoreProvider inherit="live" value={{...}}>...</StoreProvider> // scoped child (live | snapshot)
<StoreProvider value={initial} middlewares={[persistMiddleware({ key: 'app' })]}>...</StoreProvider>`}
    />

    <h2 id="write-options">Write options</h2>
    <p>
      Every write — <code>setState</code>, <code>set</code>, a <code>withBase</code> setter, the setters{' '}
      <code>useStore</code> returns, <code>useStoreSetter</code> — takes the same optional third argument.
    </p>
    <CodeBlock
      code={`type SetStateOptions = { canPropagate?: boolean; unmount?: boolean; raw?: boolean; ttl?: number };

// canPropagate: false — commit silently (no subscriber wakes)
store.set('count', 1, { canPropagate: false });

// unmount: DELETE the key instead of writing undefined (no dead entry)
store.set('sources.abc', undefined, { unmount: true });

// raw: STORE a function instead of running it as an updater
store.set('count', n => n + 1);                    // updater — n + 1 is stored
store.set('slots.onSave', onSave, { raw: true });  // the function itself is stored

// ttl: how long (ms) the written value counts as current
store.set('queries.orders', answer, { ttl: 30_000 });`}
    />
    <p>
      Without <code>raw</code>, a function is the <strong>updater form</strong> (<code>prev =&gt; next</code>): it is
      called and its return value is what lands in state — so a callback you meant to keep would silently become
      whatever it returned. The two are indistinguishable at runtime, hence the explicit flag. It works at any depth,
      down the scope chain, and from every React setter; <code>beforeChange</code> interceptors see the function
      itself. Functions do not survive <code>persistMiddleware</code> (JSON) or SSR serialization — keep them
      client-side.
    </p>

    <h3 id="ttl">Freshness (ttl)</h3>
    <p>
      A write with <code>ttl</code> records when the path was written and when it stops being current. It is a fact
      about the value, not a timer: nothing is removed and nobody is woken when it elapses. Read it back with{' '}
      <code>isStale</code>, and pull it forward with <code>expire</code> when you know the data behind a value
      changed — which is the pair a stale-while-revalidate cache needs.
    </p>
    <CodeBlock
      code={`store.set('queries.orders', answer, { ttl: 30_000 });

store.isStale('queries.orders');        // false — for the next 30 s
store.isStale('queries.orders.items');  // false — a record covers its subtree
store.getFreshness('queries.orders');   // { updatedAt, expiresAt }

store.expire('queries');                // ['queries.orders'] — stale now, value untouched
store.expire();                         // every record

// Hear it: 'recorded' | 'expired' | 'elapsed' (the ttl ran out) | 'dropped'
const stop = store.watchFreshness('queries', ({ type, path }) => {
  if (type === 'expired') refetch(path);
});

// In React
const { isStale, expiresAt } = useFreshness('queries.orders');
useOnStale('queries.orders', event => console.log(event.type));
useStoreSync('queries.orders', answer, { ttl: 30_000 });`}
    />
    <p>
      A path never written with a <code>ttl</code> is stale, and so is one whose value was last replaced by a write
      without it: a write replaces the subtree at its path, and the records inside it go with the old values. Records
      above the path stay — a change inside a current value leaves it current. The most specific record wins.{' '}
      <code>expire(path)</code> reaches the records at and below the
      path and the ancestors that contain it, and returns what it expired so the caller can refresh just that.
      Listeners hear it too, and hear a <code>ttl</code> running out — the store keeps one timer for that, only while
      somebody listens. A silent write (<code>canPropagate: false</code>) announces nothing.
      A listener is told before the value is committed, and may write: what it writes elsewhere is kept.
      Records live in the scope that commits the write, so a delegated write is recorded by its owner and a scoped
      store reads and expires through its parent.
    </p>

    <h2 id="key-types">Key types</h2>
    <table>
      <thead>
        <tr>
          <th>Type</th>
          <th>Shape</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td>
            <code>PathOf&lt;T&gt;</code>
          </td>
          <td>Union of all valid dot-paths in T.</td>
        </tr>
        <tr>
          <td>
            <code>PathValue&lt;T, P&gt;</code>
          </td>
          <td>Value type at path P.</td>
        </tr>
        <tr>
          <td>
            <code>SetStateOptions</code>
          </td>
          <td>
            <code>&#123; canPropagate?, unmount?, raw?, ttl? &#125;</code> — third argument to every write.
          </td>
        </tr>
        <tr>
          <td>
            <code>PathSetter&lt;T, P&gt;</code> · <code>FullStateSetter&lt;T&gt;</code>
          </td>
          <td>
            <code>(value | (prev =&gt; value), opts?) =&gt; void</code> — what <code>useStore</code> returns for a path,
            and for no path.
          </td>
        </tr>
        <tr>
          <td>
            <code>StoreChange&lt;T&gt;</code>
          </td>
          <td>
            <code>&#123; path, prev, next &#125;</code> — onChange / subscribeChange payload.
          </td>
        </tr>
        <tr>
          <td>
            <code>WriteContext&lt;T&gt;</code>
          </td>
          <td>
            <code>&#123; path, value, prev &#125;</code> — beforeChange payload.
          </td>
        </tr>
        <tr>
          <td>
            <code>StoreMiddleware&lt;T&gt;</code>
          </td>
          <td>
            <code>(api) =&gt; &#123; beforeChange?, onChange? &#125; | void</code>
          </td>
        </tr>
      </tbody>
    </table>

    <h2 id="advanced">Advanced Cases</h2>
    <p className="text-sm text-zinc-500 -mt-4 mb-6">
      Patterns for complex scenarios — scoped stores, derived state, async data, entity management, and custom middleware.
    </p>

    <h2 id="named-stores">Named stores (id / storeId)</h2>
    <GuideLink anchor="multiple-stores" label="Multiple stores" />
    <p>
      Give a provider an <code>id</code> and any descendant can target that store — even across a{' '}
      <em>disconnected</em> (<code>inherit</code>-less) provider that would otherwise shadow it. The id lives in a
      context-scoped registry, so it stops resolving the moment its provider unmounts — no globals, nothing to clean up.
    </p>
    <CodeBlock
      code={`<StoreProvider id="root" value={rootState}>
  <StoreProvider value={{ local: 1 }}>   {/* disconnected — no inherit */}
    <Leaf />
  </StoreProvider>
</StoreProvider>

// The { storeId } option works on every hook — resolved past the disconnect:
const [theme, setTheme] = useStore('theme', { storeId: 'root' }); // reactive
const getUser = useStoreGetter('user', { storeId: 'root' });      // imperative read
const setUser = useStoreSetter('user', { storeId: 'root' });      // imperative write

// useStoreById(id?) returns the raw StoreApi (getState / getPath / setState).
// With no id, it returns the nearest provider's store.
const rootStore = useStoreById<State>('root');
rootStore.id; // 'root' — the identity is also set on the store (logging/devtools)`}
    />
    <p>
      An explicit <code>store</code> option still wins over <code>storeId</code>. Registering an id that shadows an
      ancestor with the same id logs a warning in development (stripped in production); the nearer store wins.
    </p>

    <h2 id="derived-values">Derived values</h2>
    <GuideLink anchor="reading" label="Reading state" />
    <CodeBlock
      code={`createDerived(store, deps: Path[], compute, { equalityFn? })
  → { get, subscribe, destroy }

useDerived(derived) // reactive, re-renders only when the result changes`}
    />
    <p>
      A memoized value computed from store paths (the store’s answer to reselect / Jotai derived atoms). Recomputes when
      a dep changes; only wakes subscribers when the <em>result</em> changes. <code>compute(values, changedPath)</code>{' '}
      is told the path that changed, for an incremental update — or none when it has to compute whole: the first time, and
      when several changed since it last ran.
    </p>

    <h2 id="async-suspense">Async &amp; Suspense</h2>
    <GuideLink anchor="async" label="Async data" />
    <CodeBlock
      code={`createAsync(store, path, fetcher, { immediate?, abortable? })
  → { get, run, subscribe, suspend, destroy }
// abortable: true → fetcher(signal, ...args), the signal aborted when a newer run supersedes it

useAsync(resource)       // { status, data, error, run } — inline loading/error UI
useAsyncValue(resource)  // Suspense: throws the promise / error, returns data`}
    />
    <p>
      <code>createAsync</code> runs a fetch and writes the result straight into the store <code>path</code>, so path
      subscriptions, derived values and persistence all see it.
    </p>

    <h2 id="entity-adapter">Entity adapter</h2>
    <GuideLink anchor="collections" label="Collections & maps" />
    <CodeBlock
      code={`const adapter = createEntityAdapter<Item>({ selectId, sortComparer });

// Updaters return (map) => map for setState(path, updater):
store.setState('items', adapter.addOne(item));
store.setState('items', adapter.upsertMany(items));
store.setState('items', adapter.removeOne(id));

// Selectors over the Record<id, Item> map:
adapter.selectAll(map); adapter.selectById(map, id); adapter.selectTotal(map);`}
    />
    <p>
      The adapter only removes boilerplate — every write still copies the whole map (O(n)). For a large entity map with
      frequent per-item updates, reach for <code>createEntityStore</code> below instead.
    </p>

    <h2 id="entity-store">Entity store</h2>
    <GuideLink anchor="collections" label="Collections & maps" />
    <p>
      A standalone reactive collection for normalized data: a per-id store where a single-item write is{' '}
      <strong>O(1)</strong> and wakes only that item&apos;s watchers — nexus&apos;s answer to the atom/proxy stores. Use
      it instead of <code>setState(&apos;items.&lt;id&gt;...&apos;)</code> when the map is large and edits are frequent.
    </p>
    <CodeBlock
      code={`const items = createEntityStore<Item>(seed, { selectId, sortComparer });

// O(1) writes — only the touched id's watchers wake:
items.setOne(item);
items.updateOne(id, { name: 'New' });
items.removeOne(id);
items.batch(() => { items.updateMany(updates); items.addMany(more); });

// React bindings come from @plitzi/nexus/react:
const item = useEntityOne(items, id);  // re-renders only when THIS id changes
const ids = useEntityIds(items);       // re-renders only on add/remove
const all = useEntityAll(items);       // re-renders on any change

// Non-reactive reads + manual subscriptions also available:
items.getOne(id); items.getAll(); items.getIds(); items.has(id); items.size();
const off = items.subscribeOne(id, listener);`}
    />
    <p>
      Render large lists with <code>useIds()</code> for the row order and a per-row <code>useOne(id)</code> — editing one
      row then re-renders only that row, not the list.
    </p>

    <h2 id="middleware">Middleware</h2>
    <GuideLink anchor="cross-cutting" label="Cross-cutting concerns" />
    <p>
      A middleware is <code>(api) =&gt; &#123; beforeChange?, onChange? &#125; | void</code>. <code>onChange</code>{' '}
      observes each committed <code>&#123; path, prev, next &#125;</code>; <code>beforeChange</code> runs before a write
      commits and can transform the value or return <code>CANCEL</code> to block it.
    </p>
    <table>
      <thead>
        <tr>
          <th>Export</th>
          <th>What it does</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td>
            <code>loggerMiddleware(opts?)</code>
          </td>
          <td>
            Logs every change. Pass a sink fn or <code>&#123; filter, sink &#125;</code>.
          </td>
        </tr>
        <tr>
          <td>
            <code>persistMiddleware(opts)</code>
          </td>
          <td>
            Mirror to storage + rehydrate. <code>key, storage, partialize, version, migrate, merge, writes</code>{' '}
            (<code>'tick'</code> gathers a synchronous run&rsquo;s changes into one write). With{' '}
            <code>paths</code>, each subtree is written and restored at its own location, shaped by{' '}
            <code>partializePath</code> (what is written) and <code>mergePath</code> (what the stored value becomes,
            given the value the path holds now). When one of them, or a subscriber, throws while restoring, what was
            stored is kept and the failure goes to <code>onError</code>, or to the console when nobody has one.
          </td>
        </tr>
        <tr>
          <td>
            <code>historyMiddleware(opts?)</code>
          </td>
          <td>
            Records the time-travel action log. Read it with <code>useStoreHistory</code>.
          </td>
        </tr>
        <tr>
          <td>
            <code>reduxDevToolsMiddleware(opts?)</code>
          </td>
          <td>Connect to the Redux DevTools extension (actions + time-travel). No-op without it.</td>
        </tr>
        <tr>
          <td>
            <code>cascade(middleware)</code>
          </td>
          <td>Marks a middleware so nested providers inherit it.</td>
        </tr>
      </tbody>
    </table>
    <CodeBlock
      code={`import { createStore, CANCEL } from '@plitzi/nexus';

// Your own middleware — intercept, transform or cancel writes:
const guard = api => ({
  beforeChange: ({ path, value }) => {
    if (path === 'role' && !isAdmin) return CANCEL;
    if (path === 'qty') return Math.min(value, 10);
    return undefined; // pass through unchanged
  },
  onChange: ({ path, next }) => track(path)
});

createStore(initial, { middlewares: [guard] });`}
    />

    <h2 id="time-travel">Time-travel / history</h2>
    <CodeBlock
      code={`createStore(initial, { middlewares: [historyMiddleware({ limit, path, shouldRecord })] });

// In a component:
const { entries, index, canUndo, canRedo, undo, redo, travelTo, clear } =
  useStoreHistory<State>();

// Imperatively (or undefined when historyMiddleware isn't added):
const history = getStoreHistory(store);`}
    />
    <p>
      History is only recorded when <code>historyMiddleware()</code> is on the store. Without it,{' '}
      <code>useStoreHistory</code> returns an empty, no-op view (and warns in development).
    </p>
  </Prose>
);

export default ApiReference;
