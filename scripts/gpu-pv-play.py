"""Circuit Run and a separate ray-traced still for the offline Arc guest."""
import hashlib


WIDTH, HEIGHT = 320, 200
LEVEL = ('..*..#..G',
         '.##..#.#.',
         '...#.*.#.',
         '.#.#.#.#.',
         '.#..*#...')
MOVES = {'w': (0, -1), 'a': (-1, 0), 's': (0, 1), 'd': (1, 0)}
ROUTE = 'dwwwwddddsssswwddwwdd'
VIEWER_ROUTE = ROUTE[2:]  # A click replaces the wall test and the first move up.


class Circuit:
    def __init__(self):
        self.tiles = ['.#*G'.index(tile) for row in LEVEL for tile in row]
        self.x, self.y = 0, 4
        self.score = 0
        self.won = False

    def move(self, key):
        dx, dy = MOVES[key]
        x, y = self.x + dx, self.y + dy
        if self.won or not (0 <= x < 9 and 0 <= y < 5):
            return
        i = y * 9 + x
        if self.tiles[i] == 1 or (self.tiles[i] == 3 and self.score < 3):
            return
        self.x, self.y = x, y
        if self.tiles[i] == 2:
            self.score += 1
            self.tiles[i] = 0
        self.won = self.tiles[i] == 3

    def uniforms(self):
        return self.tiles + [self.x, self.y, self.score, int(self.won)]


GAME = b"""#version 430 core
layout(location=0) uniform int board[49];
out vec4 color;
float box(vec2 p, vec2 halfSize, float radius) {
    vec2 d = abs(p) - halfSize + radius;
    return 1.0 - smoothstep(radius-.65, radius+.65, length(max(d, 0.)) + min(max(d.x,d.y),0.));
}
void main() {
    vec2 p = vec2(gl_FragCoord.x, 200.-gl_FragCoord.y);
    vec3 night = vec3(.023,.045,.105), mint = vec3(.09,.95,.89), gold = vec3(1.,.68,.12);
    bool won = board[48] != 0;
    vec3 accent = won ? vec3(.39,1.,.58) : mint;
    vec3 c = night + vec3(.035,.065,.11)*(1.-p.y/200.);
    vec2 uv = p - vec2(16.,30.);
    ivec2 cell = ivec2(floor(uv/32.));
    if (all(greaterThanEqual(cell,ivec2(0))) && cell.x < 9 && cell.y < 5) {
        vec2 q = mod(uv,32.)-16.;
        int tile = board[cell.x+cell.y*9];
        c = mix(c,vec3(.066,.12,.215),box(q,vec2(15.5),3.));
        c += vec3(.1,.17,.23)*box(q,vec2(1.25),1.);
        if (tile==1) {
            c = mix(c,vec3(.24,.35,.51),box(q,vec2(15.),4.));
            c = mix(c,vec3(.12,.19,.31),box(q-vec2(0.,1.),vec2(14.),4.));
            c += .075*box(q,vec2(10.),2.)*step(4.,mod(q.x+q.y,8.));
        }
        if (tile==2) {
            float gem = abs(q.x)*1.2+abs(q.y);
            c += gold*.38*exp(-.015*dot(q,q));
            c = mix(c, gold, 1.-smoothstep(8.5,10.,gem));
            c += vec3(.04,.19,.36)*(1.-smoothstep(4.,6.,gem));
        }
        if (tile==3) {
            vec3 gate = board[47]==3 ? vec3(.39,1.,.58) : vec3(1.,.27,.42);
            c += gate*(box(q,vec2(12.),5.)-box(q,vec2(10.),4.)+.24);
            c = mix(c, gate, box(vec2(q.x-abs(q.y)*.7+1.,q.y),vec2(1.6,5.),1.));
        }
        if (cell==ivec2(board[45],board[46])) {
            c += accent*.5*exp(-.008*dot(q,q));
            c = mix(c,accent,box(q,vec2(10.,9.),5.));
            c = mix(c,night,box(q+vec2(0.,3.),vec2(7.,3.25),2.5));
            c += accent*box(vec2(abs(q.x)-3.,q.y+3.),vec2(1.,1.6),.9);
            c += .85*box(q-vec2(0.,4.),vec2(3.,.7),.5);
        }
    }
    for (int i=0;i<3;i++) {
        vec2 q = p - vec2(27.+i*26.,15.);
        c = mix(c, i<board[47] ? gold : vec3(.17,.25,.36),box(q,vec2(10.,4.),2.));
    }
    float track = box(p-vec2(199.,15.),vec2(104.,3.),2.);
    c = mix(c, p.x < 95.+(won?208.:board[47]*52.) ? accent : vec3(.12,.21,.32),track);
    color = vec4(c,1.);
}
"""


ORBIT = b"""#version 430 core
out vec4 color;
const vec3 sun = vec3(-.8192,.4915,.2949);
const vec3 center = vec3(.6,1.48,-5.);
const vec3 axis = vec3(-.28,.91,.304);
float hash(vec2 p) {
    vec3 v = fract(p.xyx*vec3(.1031,.1030,.0973));
    v += dot(v,v.yzx+33.33);
    return fract((v.x+v.y)*v.z);
}
float sphere(vec3 o,vec3 d,vec3 pos,float r) {
    vec3 q = o-pos;
    float b = dot(q,d), h = b*b-dot(q,q)+r*r;
    return h>0. ? -b-sqrt(h) : -1.;
}
vec3 sky(vec3 o,vec3 d) {
    vec3 c = mix(vec3(.88,.265,.15),vec3(.045,.04,.17),smoothstep(-.06,.36,d.y));
    c *= 1.-.68*smoothstep(.25,.65,d.y);
    vec2 star = d.xy*205.;
    c += step(.987,hash(floor(star)))*(1.-smoothstep(.08,.48,length(fract(star)-.5)));
    float t = sphere(o,d,center,1.14);
    float b = dot(center-o,axis)/dot(d,axis);
    float radius = length(o+b*d-center);
    if (t>0.) {
        vec3 n = normalize(o+t*d-center);
        float lat = dot(n,axis) + .008*sin(n.x*16.)*sin(n.y*11.);
        float bands = .45+.20*sin(lat*27.)+.12*sin(lat*74.)+.055*cos(lat*201.);
        vec3 albedo = mix(vec3(.78,.19,.065),vec3(1.,.82,.52),bands);
        albedo = mix(albedo,vec3(.94,.79,.64),smoothstep(.2,.45,abs(lat)));
        c = albedo*(.06+1.3*max(0.,dot(n,sun))) + vec3(.018,.028,.097);
        c += vec3(.1,.65,.94)*pow(1.-abs(dot(n,d)),4.);
    }
    if (b>0. && (t<0. || b<t) && radius>1.43 && radius<2.31) {
        float light = sphere(o+b*d,sun,center,1.14)>0. ? .18 : 1.;
        float dust = .64+.15*cos(radius*42.)+.18*sin(radius*129.);
        if (radius>1.89 && radius<1.96) dust *= .06;
        c = mix(c,vec3(.98,.82,.61)*light,dust);
    }
    vec3 moon = vec3(-2.07,1.55,-5.5);
    t = sphere(o,d,moon,.29);
    if (t>0.) {
        vec3 n = normalize(o+t*d-moon);
        c = vec3(.06,.065,.16)+vec3(.56,.8,.97)*max(dot(n,sun),0.);
    }
    return c;
}
vec3 trace(vec2 p) {
    vec3 d = normalize(vec3(p.x,p.y+.174,-1.));
    if (d.y>=0.) return sky(vec3(0.),d);
    vec3 hit = d*(-.38/d.y);
    float w = sin(65.*hit.z+2.5*sin(hit.x*11.))+.52*sin(111.*hit.z+hit.x*15.);
    vec3 n = normalize(vec3(.012*sin(31.*hit.x+hit.z*9.),1.,.017*w));
    vec3 r = reflect(d,n);
    vec3 c = sky(hit,r);
    return mix(vec3(.014,.076,.15),c, .78*exp(4.*d.y)) + .04*max(w,0.);
}
void main() {
    vec3 c = vec3(0.);
    for (int y=0;y<3;y++) for (int x=0;x<3;x++) {
        vec2 q = gl_FragCoord.xy+(vec2(x,y)-1.)/3.;
        c += trace((q-vec2(160.,100.))/216.);
    }
    color = vec4(pow(clamp(c/9.,0.,1.),vec3(.76)),1.);
}
"""


def pixel(frame, x, y):
    pos = (y * WIDTH + x) * 4
    return frame[pos:pos + 3]


def verify_board(game, frame):
    if len(frame) != WIDTH * HEIGHT * 4:
        raise RuntimeError('Incomplete game frame')
    for i, tile in enumerate(game.tiles):
        x, y = i % 9, i // 9
        r, g, b = pixel(frame, 32 + 32 * x, 51 + 32 * y)
        if ((r < 140 and g > 215 and b > 115) != ((x, y) == (game.x, game.y))
                or (r > 235 and g > 150 and b < 150) != (tile == 2)):
            raise RuntimeError('The viewer does not show the player and remaining charges')
    for i in range(3):
        r, g, b = pixel(frame, 27 + 26 * i, 15)
        if (r > 235 and g > 150 and b < 60) != (i < game.score):
            raise RuntimeError('The viewer did not update the score')


def play(press, draw, click=None):
    game = Circuit()

    def picture():
        frame = draw(game.uniforms())
        verify_board(game, frame)
        return frame

    shots = [picture()]
    if click is not None:
        x, y = click()
        if not (24 <= x <= 40 and 134 <= y <= 150):
            raise RuntimeError('Click missed the cell above the player')
        game.move('w')
        if (game.x, game.y) != (0, 3) or picture() == shots[0]:
            raise RuntimeError('Click did not move the player')
    for index, key in enumerate(VIEWER_ROUTE if click is not None else ROUTE):
        received = press(key)
        if received != key:
            raise RuntimeError('Input did not reach the game window')
        game.move(received)
        frame = picture()
        if click is None and index == 0 and (game.x, game.y) != (0, 4):
            raise RuntimeError('Walked through a wall')
        if game.score == 2 and len(shots) == 1:
            shots.append(frame)
    if not game.won or game.score != 3 or len(shots) != 2:
        raise RuntimeError('Did not collect all three charges and reach the gate')
    return [*shots, frame]


def verify_scene(frame):
    if len(frame) != WIDTH * HEIGHT * 4:
        raise RuntimeError('Incomplete planet render')
    # Check the lit face, night side, and textured reflection separately.
    def count(x0, y0, w, h, match):
        return sum(match(*pixel(frame, x, y)) for y in range(y0, y0+h) for x in range(x0, x0+w))

    sea = {bytes(pixel(frame, x, y)) for y in range(144, 200) for x in range(WIDTH)}
    if (count(150, 30, 32, 46, lambda r, g, b: r > 150 and r > g > b) < 750
            or count(200, 41, 21, 43, lambda r, g, b: max(r, g, b) < 100) < 400
            or len(sea) < 400):
        raise RuntimeError('Missing planet, shadow or ocean reflection')


def contact_sheet(shots):
    # Fixed-size top-down BGRX pixels only. The host supplies the image header.
    if len(shots) != 4 or any(len(s) != WIDTH * HEIGHT * 4 for s in shots):
        raise RuntimeError('Expected three game frames and one still')
    sheet = bytearray()
    stride = WIDTH * 4
    for left, right in (shots[:2], shots[2:]):
        for row in range(0, HEIGHT * stride, stride):
            sheet.extend(left[row:row + stride])
            sheet.extend(right[row:row + stride])
    sheet[0::4], sheet[2::4] = sheet[2::4], sheet[0::4]
    sheet[3::4] = b'\xff' * (len(sheet) // 4)
    return sheet, hashlib.sha256(sheet).hexdigest()
