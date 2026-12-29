/* Tests gpuva.c, the very file that goes into the driver, against a pretended Windows that hands out GPU addresses the
 * way the real one does: the first free place from the lowest allowed address on, in steps of 64 KB (4 KB for small
 * blocks). gpuva-test.sh builds and runs it. */
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>

/* This much of the kernel, so that gpuva.c runs in an ordinary program */
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <string.h>
#include <linux/types.h>
typedef uint64_t u64;
typedef unsigned long ulong;
#define SZ_1K 0x400ull
#define SZ_64K 0x10000ull
#define SZ_1M 0x100000ull
#define SZ_1G 0x40000000ull
#define SZ_8G 0x200000000ull
#define PAGE_SIZE 4096ull
#define READ_ONCE(x) __atomic_load_n(&(x), __ATOMIC_RELAXED)
#define WRITE_ONCE(x, v) __atomic_store_n(&(x), (v), __ATOMIC_RELAXED)
#define ALIGN(x, a) (((x) + (a) - 1) & ~((u64)(a) - 1))
#define IS_ALIGNED(x, a) (((x) & ((u64)(a) - 1)) == 0)
#define module_param(a, b, c)
#define MODULE_PARM_DESC(a, b)
static inline bool is_power_of_2(u64 n) { return n && !(n & (n - 1)); }
typedef struct { _Atomic long long v; } atomic64_t;
static inline long long atomic64_fetch_add(long long i, atomic64_t *a) { return atomic_fetch_add_explicit(&a->v, i, memory_order_seq_cst); }
#include "d3dkmthk.h"
struct dxgprocess { atomic64_t va_next; };
struct dxgadapter { struct d3dkmthandle host_handle; };
static const struct d3dkmthandle zerohandle;
int dxgvmb_send_map_gpu_va(struct dxgprocess *p, struct d3dkmthandle h, struct dxgadapter *a, struct d3dddi_mapgpuvirtualaddress *args);
int dxgvmb_send_free_gpu_va(struct dxgprocess *p, struct dxgadapter *a, struct d3dkmt_freegpuvirtualaddress *args);
int dxg_map_gpu_va(struct dxgprocess *p, struct dxgadapter *a, struct d3dddi_mapgpuvirtualaddress *args);
#include "gpuva.c"

#define LOW 0xb80200000000ull
#define HIGH 0xefffffffffffull
#define PENDING 259
static pthread_mutex_t m = PTHREAD_MUTEX_INITIALIZER;
static struct range { u64 a, b; int big; } *r;
static long n, room, maps, frees, bad_frees;
static u64 refuse_from = ~0ull, fence;
static int free_fails;
static long failed;
#define CHECK(x) do { if (!(x)) { printf("  WRONG line %d: %s\n", __LINE__, #x); failed++; } } while (0)

static long after(u64 a) { long lo = 0, hi = n; while (lo < hi) { long k = (lo + hi) / 2; if (r[k].b > a) hi = k; else lo = k + 1; } return lo; }

int dxgvmb_send_map_gpu_va(struct dxgprocess *p, struct d3dkmthandle h, struct dxgadapter *a, struct d3dddi_mapgpuvirtualaddress *q)
{
	u64 size = q->size_in_pages * PAGE_SIZE, step = size >= SZ_64K ? SZ_64K : 4096, at;
	(void)p; (void)a;
	if (h.v || !q->size_in_pages || q->size_in_pages > 1ull << 36) return -22;
	pthread_mutex_lock(&m);
	maps++;
	at = q->base_address ? q->base_address : ALIGN(q->minimum_address, step);
	long k = after(at);
	if (!q->base_address)
		for (; k < n && r[k].a < at + size; k++) at = ALIGN(r[k].b, step);
	if (at >= refuse_from || at + size - 1 > q->maximum_address || (k < n && r[k].a < at + size)) { pthread_mutex_unlock(&m); return -12; }
	if (n == room) r = realloc(r, (room = room ? 2 * room : 1024) * sizeof(*r));
	k = after(at);
	memmove(r + k + 1, r + k, (n - k) * sizeof(*r));
	r[k] = (struct range){ at, at + size, 0 };
	n++;
	q->virtual_address = at;
	q->paging_fence_value = ++fence;
	pthread_mutex_unlock(&m);
	return PENDING;
}

static int drop(u64 at, u64 size)
{
	long k = after(at);
	if (k == n || r[k].a != at || r[k].b != at + size) return -1;
	memmove(r + k, r + k + 1, (n - k - 1) * sizeof(*r));
	n--;
	return 0;
}

int dxgvmb_send_free_gpu_va(struct dxgprocess *p, struct dxgadapter *a, struct d3dkmt_freegpuvirtualaddress *q)
{
	(void)p;
	pthread_mutex_lock(&m);
	frees++;
	int ret = free_fails ? -5 : 0;
	if (!ret && (q->adapter.v != a->host_handle.v || drop(q->base_address, q->size))) { bad_frees++; ret = -22; }
	pthread_mutex_unlock(&m);
	return ret;
}

static struct dxgprocess proc;
static struct dxgadapter card = { .host_handle = { .v = 0x40000123 } };
static void fresh(void)
{
	n = maps = frees = bad_frees = 0; refuse_from = ~0ull; free_fails = 0; va_taken = va_shared = 0;
	va_align_kb = 1024; va_align_from = LOW; va_ring_mb = 131072; memset(&proc, 0, sizeof(proc));
}
static struct d3dddi_mapgpuvirtualaddress ask(u64 bytes) { return (struct d3dddi_mapgpuvirtualaddress){ .minimum_address = LOW, .maximum_address = HIGH, .size_in_pages = bytes / 4096, .allocation = { .v = 7 }, .driver_protection = 0x20000002 }; }
static void mark(u64 at) { pthread_mutex_lock(&m); long k = after(at); r[k].big = 1; pthread_mutex_unlock(&m); }

/* no two big blocks in one MB, and each starts at a multiple */
static long mixed(void)
{
	long bad = 0; u64 end = 0;
	for (long k = 0; k < n; k++) {
		if (!r[k].big) continue;
		if (r[k].a % SZ_1M || r[k].a / SZ_1M < end) bad++;
		end = (r[k].b + SZ_1M - 1) / SZ_1M;
	}
	return bad;
}
static u64 rnd(unsigned *s) { u64 x = rand_r(s); return x << 15 ^ (u64)rand_r(s); }
static u64 some_size(unsigned *s) { static const u64 kb[] = { 64, 64, 64, 128, 488, 1024, 1188, 2048, 5461, 8192, 32768 }; return rnd(s) % 40 ? kb[rnd(s) % 11] * 1024 : (64 + rnd(s) % 3000) * 4096; }

struct live { u64 at, size; };
static void *worker(void *arg)
{
	unsigned s = (unsigned)(uintptr_t)arg; enum { MOST = 300 }; struct live l[MOST]; int c = 0;
	for (int i = 0; i < 20000; i++) {
		if (c == MOST || (c && rnd(&s) % 2)) {
			int k = rnd(&s) % c;
			pthread_mutex_lock(&m); if (drop(l[k].at, l[k].size)) { printf("  lost a block\n"); failed++; } pthread_mutex_unlock(&m);
			l[k] = l[--c];
		} else {
			struct d3dddi_mapgpuvirtualaddress q = ask(l[c].size = some_size(&s) / 4096 * 4096);
			if (dxg_map_gpu_va(&proc, &card, &q) != PENDING) { printf("  refused\n"); failed++; continue; }
			l[c].at = q.virtual_address; mark(q.virtual_address); c++;
		}
	}
	return NULL;
}

int main(void)
{
	struct d3dddi_mapgpuvirtualaddress q, w; unsigned s = 1;

	puts("1 requests that aren't Intel's big ones go to Windows unchanged, with one call");
	struct { const char *what; u64 base, low, high, bytes; } plain[] = {
		{ "other maker, no limits", 0, 0, 0xffffffffffffull, 8 << 20 }, { "other maker, low range", 0, 0x100000000ull, 0x7fffffffffffull, 8 << 20 },
		{ "just below", 0, LOW - 4096, HIGH, 8 << 20 }, { "other maker, highest range", 0, 0xffff800000000000ull, ~0ull, 8 << 20 }, { "Intel's own small range", 0, 0x800400000000ull, 0xb801ffffffffull, 8 << 20 },
		{ "fixed address", LOW + SZ_1G, LOW, HIGH, 8 << 20 }, { "60 KB", 0, LOW, HIGH, 61440 }, { "4 KB", 0, LOW, HIGH, 4096 },
		{ "narrow range", 0, LOW, LOW + SZ_1G, 1 << 20 }, { "range upside down", 0, HIGH, LOW, 1 << 20 }, { "bigger than the ring", 0, LOW, HIGH, 200 * SZ_1G },
		{ "at the very top", 0, ~0ull - SZ_1M, ~0ull, 1 << 16 } };
	for (unsigned i = 0; i < sizeof(plain) / sizeof(*plain); i++) {
		fresh(); q = ask(plain[i].bytes); q.base_address = plain[i].base; q.minimum_address = plain[i].low; q.maximum_address = plain[i].high; w = q;
		int want = dxgvmb_send_map_gpu_va(&proc, zerohandle, &card, &w); fresh(); fence = 0; w.paging_fence_value = want > 0 ? 1 : 0;
		int got = dxg_map_gpu_va(&proc, &card, &q);
		if (got != want || memcmp(&q, &w, sizeof(q)) || maps > 1 || frees || proc.va_next.v) { printf("  WRONG: %s\n", plain[i].what); failed++; }
		fence = 0;
	}
	fresh(); q = ask(4096); q.size_in_pages = 1ull << 63; CHECK(dxg_map_gpu_va(&proc, &card, &q) == -22);
	fresh(); q = ask(4096); q.size_in_pages = (1ull << 52) + 16; CHECK(dxg_map_gpu_va(&proc, &card, &q) == -22);

	puts("2 the switch: 0 and silly values turn it off");
	ulong off[] = { 0, 3, 100, 1000, 1ul << 22, 1ul << 53, 1ul << 54, ~0ul };
	for (unsigned i = 0; i < 8; i++) { fresh(); va_align_kb = off[i]; for (int k = 0; k < 3; k++) { q = ask(1 << 16); dxg_map_gpu_va(&proc, &card, &q); CHECK(q.virtual_address == LOW + k * SZ_64K); } }

	puts("3 glxgears' own list of blocks: colour and depth picture share no MB");
	fresh(); u64 gears[] = { 64, 64, 64, 64, 64, 2048, 2048, 488, 1188 };
	for (int i = 0; i < 9; i++) { q = ask(gears[i] * 1024); CHECK(dxg_map_gpu_va(&proc, &card, &q) == PENDING); CHECK(q.minimum_address == LOW && q.maximum_address == HIGH && q.allocation.v == 7); CHECK(q.paging_fence_value); mark(q.virtual_address); }
	CHECK(!mixed() && maps == 9 && !frees);

	puts("4 200,000 random blocks come and go, up to 4000 at a time, over many laps of a small ring");
	fresh(); va_ring_mb = 65536; { static struct live l[4000]; int c = 0; long worst = 0; u64 low = ~0ull, high = 0;
		for (int i = 0; i < 400000; i++) {
			if (c == 4000 || (c && rnd(&s) % 100 < 49)) { int k = rnd(&s) % c; CHECK(!drop(l[k].at, l[k].size)); l[k] = l[--c]; continue; }
			long before = maps; q = ask(l[c].size = some_size(&s) / 4096 * 4096); CHECK(dxg_map_gpu_va(&proc, &card, &q) == PENDING);
			if (maps - before > worst) worst = maps - before;
			l[c++].at = q.virtual_address; mark(q.virtual_address); if (q.virtual_address < low) low = q.virtual_address; if (q.virtual_address > high) high = q.virtual_address;
			if (i % 5000 == 0) CHECK(!mixed());
		}
		CHECK(!mixed()); CHECK(!va_shared); CHECK(!bad_frees); CHECK(n == c); CHECK(low >= LOW + SZ_8G && high < LOW + SZ_8G + 65536 * SZ_1M + SZ_1G);
		printf("  %d blocks alive, laps %.1f, addresses taken %lu times, at most %ld questions for one block, blocks without own MB: %lu\n", c, (double)proc.va_next.v / (65536.0 * SZ_1M), va_taken, worst, va_shared); }

	puts("5 a wrap-around straight into 4000 long-lived neighbours");
	fresh(); va_ring_mb = 8192; for (int i = 0; i < 4000; i++) { q = ask(1 << 16); dxg_map_gpu_va(&proc, &card, &q); mark(q.virtual_address); }
	proc.va_next.v = 8192 * SZ_1M; { long before = maps; q = ask(1188 << 10); CHECK(dxg_map_gpu_va(&proc, &card, &q) == PENDING); mark(q.virtual_address); CHECK(!mixed()); CHECK(!va_shared); printf("  %ld questions\n", maps - before); }

	puts("6 the ring is full: the block goes where Windows puts it, nothing is lost");
	fresh(); va_ring_mb = 64; for (int i = 0; i < 64; i++) { q = ask(1 << 16); dxg_map_gpu_va(&proc, &card, &q); mark(q.virtual_address); }
	q = ask(1 << 16); { long had = n; CHECK(dxg_map_gpu_va(&proc, &card, &q) == PENDING); CHECK(q.virtual_address == LOW || IS_ALIGNED(q.virtual_address, SZ_1M)); CHECK(n == had + 1); CHECK(!bad_frees); printf("  landed at %llx, blocks without own MB: %lu\n", (unsigned long long)q.virtual_address, va_shared); }

	puts("7 Windows refuses the wanted address: the request goes out as it came");
	fresh(); refuse_from = LOW + SZ_8G; q = ask(1 << 20); CHECK(dxg_map_gpu_va(&proc, &card, &q) == PENDING); CHECK(q.virtual_address == LOW); CHECK(maps == 2 && va_shared == 1);
	fresh(); refuse_from = 0; q = ask(1 << 20); CHECK(dxg_map_gpu_va(&proc, &card, &q) == -12);

	puts("8 a block that can't be taken back is used");
	fresh(); q = ask(1 << 16); dxg_map_gpu_va(&proc, &card, &q); proc.va_next.v = 0; free_fails = 1; q = ask(1 << 16); CHECK(dxg_map_gpu_va(&proc, &card, &q) == PENDING); CHECK(q.virtual_address == LOW + SZ_8G + SZ_64K && n == 2);

	puts("9 eight threads of one program at the same time, small ring");
	fresh(); va_ring_mb = 32768; { pthread_t t[8]; for (long i = 0; i < 8; i++) pthread_create(&t[i], NULL, worker, (void *)(i + 1)); for (int i = 0; i < 8; i++) pthread_join(t[i], NULL);
		CHECK(!mixed()); CHECK(!va_shared); CHECK(!bad_frees); printf("  %ld blocks alive, addresses taken %lu times, questions per block %.3f\n", n, va_taken, (double)maps / (maps - frees)); }

	printf(failed ? "FAILED: %ld\n" : "ALL GOOD\n", failed);
	return failed != 0;
}