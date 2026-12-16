#!/usr/bin/env python3
"""
Charm M1 Rev 1.3 — Parametric 3D Printable Enclosure + Full Boolean Clash Audit
===============================================================================
Coordinate system matches PCB1 (EasyEDA Pro Rev 1.3):
  X: [0, 50.04] mm   (Left -> Right, center = 25.02)
  Y: [-50.04, 0] mm  (Bottom -> Top, center = -25.02)
  Z: PCB bottom = 0.00 mm, PCB top = +1.60 mm
     +Z = Front (Screen / Top SMT components / Mic / LED)
     -Z = Back  (603450 1000mAh LiPo battery + 2030 sealed cavity speaker)

Outputs:
  outputs/CharmM1-FrontShell.stl & .step
  outputs/CharmM1-BackShell.stl  & .step
  outputs/CharmM1-TalkButton.stl & .step
  outputs/CharmM1-FullAssembly.step
  previews/enclosure-views.png   (Isometric + Front/Back + X-Z / Y-Z cross-sections)
"""

from pathlib import Path
import math
import cadquery as cq
import trimesh
import numpy as np
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from mpl_toolkits.mplot3d.art3d import Poly3DCollection

ROOT = Path(__file__).resolve().parent
OUT_DIR = ROOT / "outputs"
PREV_DIR = ROOT / "previews"
OUT_DIR.mkdir(parents=True, exist_ok=True)
PREV_DIR.mkdir(parents=True, exist_ok=True)

# ---------------------------------------------------------------------------
# 1. Exact Rev 1.3 PCB & Component Coordinates (sourced directly from CPL.csv)
# ---------------------------------------------------------------------------
PCB_W = 50.04
PCB_H = 50.04
PCB_T = 1.60
PCB_CX = PCB_W / 2.0      #  25.02
PCB_CY = -PCB_H / 2.0     # -25.02

# 4 x M2 mounting holes (Ø2.2 mm NPTH, 3.505 mm corner inset -> 43.03 mm pitch)
M2_HOLES = [
    (3.505, -3.505),    # H1 top-left
    (46.533, -3.505),   # H2 top-right
    (3.505, -46.533),   # H3 bottom-left
    (46.533, -46.533),  # H4 bottom-right
]

# Exact component centers on PCB top (+Z = PCB_T = 1.60)
J1_USBC = (25.908, -45.212)   # TYPE-C-31-M-12 (front shell at Y=-50.30, height 3.2mm)
J2_BAT  = (5.461,  -38.989)   # B2B-PH-SM4-TB vertical JST-PH 2P (mated H 8.6mm + 1.6mm wire bend = 10.2mm)
J3_SPK  = (45.593, -39.243)   # 533980271 vertical Molex 1.25mm 2P (mated H ~6.0mm + wire = 7.2mm)
J4_LCD  = (25.019, -32.766)   # 1.25-7P LT vertical SMD MX1.25 7P (body 13.9x4.0x4.7mm, mated+wire H 6.8mm)
SW1_TLK = (47.879, -24.384)   # K2-1114SA-A4SW-06 side-press TALK switch (actuator at X=50.47, Zc=3.35)
SW4_PWR = (3.175,  -21.717)   # K3-1296S-E1 slide power switch (slider at X=-0.22, Zc=2.35)
LED1_XY = (9.017,  -4.953)    # WS2812C-2020-V6 status LED (outside screen!)
MK1_XY  = (45.974, -9.017)    # LMA3729T381-OAC03 top-port MEMS mic (H=1.1mm, acoustic port on top)
C22_XY  = (36.957, -45.466)   # 220uF/10V electrolytic cap (Ø6.3, H=5.4mm)
U1_XY   = (25.019, -16.256)   # ESP32-S3-WROOM-1-N16R8 (18.0 x 25.5 x 3.1mm, antenna at Y in [-7.5, 0])

# External off-the-shelf module dimensions
# ST7789VW 1.3" 240x240 7-pin IPS module (user's exact module drawing)
LCD_W, LCD_H, LCD_T = 27.78, 39.22, 3.20
LCD_CX, LCD_CY = PCB_CX, -25.00           # X=[11.13, 38.91], Y=[-44.61, -5.39]
LCD_AA_W, LCD_AA_H = 23.40, 23.40         # Active glass viewing window
LCD_AA_CY = -25.00

# 603450 1000mAh LiPo battery (50 x 34 x 6.0 mm nominal; +0.4mm/side bay clearance)
BAT_W, BAT_H, BAT_T = 50.0, 34.0, 6.0
BAT_CX, BAT_CY = PCB_CX, -24.40           # Y=[-41.4, -7.4] -> clears Wi-Fi antenna (Y>-7.4) AND M2 bosses!

# 2030 sealed cavity speaker (30 x 20 x 5.0 mm nominal)
SPK_W, SPK_H, SPK_T = 30.0, 20.0, 5.0
SPK_CX, SPK_CY = PCB_CX, -29.50           # Back-lower center, furthest from top-right MK1 mic!

# ---------------------------------------------------------------------------
# 2. Parametric Enclosure Envelope
# ---------------------------------------------------------------------------
PCB_GAP   = 0.70       # radial clearance around 50.04mm square PCB (clears inner corner radius cleanly!)
WALL      = 2.20       # shell wall thickness (FDM/SLA/MJF friendly)
CORNER_R  = 4.50       # outer vertical corner radius (inner R=2.30 -> diag inset 0.67mm < 0.70mm gap!)
EDGE_R    = 1.60       # front/back perimeter fillet radius

IN_W  = PCB_W + 2 * PCB_GAP               # 51.14 mm
IN_H  = PCB_H + 2 * PCB_GAP               # 51.14 mm
OUT_W = IN_W + 2 * WALL                   # 55.54 mm
OUT_H = IN_H + 2 * WALL                   # 55.54 mm

# Z-Stackup planes
Z_PCB_BOT    = 0.00
Z_PCB_TOP    = PCB_T                      # +1.60 mm
Z_SEAM       = Z_PCB_TOP                  # Front/Back parting line at PCB top face (+1.60 mm)

# Front cavity:
#   PCB top (+1.60) -> J2 mated+wire = +11.80 -> inner ceiling = +12.30 (+0.50mm clear above J2 wire bend!)
#   Screen back = +8.95 (+0.55mm clear above J4 MX1.25 7P mated+wire=8.40, +1.95mm clear above C22=7.00!)
Z_FRONT_IN   = 12.30                      # inner front ceiling (10.70mm above PCB top!)
Z_FRONT_OUT  = Z_FRONT_IN + 2.00          # +14.30 mm outer front face
Z_LCD_BACK   = Z_FRONT_IN - LCD_T - 0.15  # +8.95 mm (0.15mm foam tape cushion)

# Back cavity:
#   PCB bottom (0.00) -> 0.4mm kapton/foam pad -> Battery Z=[-6.40, -0.40]
#   -> 0.5mm divider gap -> Speaker Z=[-11.90, -6.90] -> inner floor = -12.00 -> outer back = -14.00
Z_BAT_TOP    = -0.40
Z_BAT_BOT    = Z_BAT_TOP - BAT_T          # -6.40 mm
Z_SPK_TOP    = Z_BAT_BOT - 0.50           # -6.90 mm
Z_SPK_BOT    = Z_SPK_TOP - SPK_T          # -11.90 mm
Z_BACK_IN    = Z_SPK_BOT - 0.10           # -12.00 mm
Z_BACK_OUT   = Z_BACK_IN - 2.00           # -14.00 mm

TOTAL_THICKNESS = Z_FRONT_OUT - Z_BACK_OUT  # 26.20 mm

# ---------------------------------------------------------------------------
# Helper: Rounded Rectangle Extrusion centered at (cx, cy) from z0 to z1
# ---------------------------------------------------------------------------
def rbox(cx, cy, w, h, z0, z1, r):
    return (
        cq.Workplane("XY")
        .workplane(offset=z0)
        .center(cx, cy)
        .rect(w, h)
        .extrude(z1 - z0)
        .edges("|Z")
        .fillet(r)
    )

def box_xyz(x0, x1, y0, y1, z0, z1):
    return (
        cq.Workplane("XY")
        .workplane(offset=z0)
        .center((x0 + x1) / 2.0, (y0 + y1) / 2.0)
        .rect(x1 - x0, y1 - y0)
        .extrude(z1 - z0)
    )

# ---------------------------------------------------------------------------
# 3. Build Internal Mockups (for exact 3D boolean clash check & assembly STEP)
# ---------------------------------------------------------------------------
def build_internals():
    parts = {}

    # PCB with 4 M2 holes
    pcb = box_xyz(0, PCB_W, -PCB_H, 0, Z_PCB_BOT, Z_PCB_TOP)
    for hx, hy in M2_HOLES:
        pcb = pcb.cut(cq.Workplane("XY").center(hx, hy).circle(1.1).extrude(PCB_T + 1.0))
    parts["PCB"] = pcb

    # Key components on PCB top (+Z = Z_PCB_TOP)
    parts["U1_ESP32"] = box_xyz(U1_XY[0] - 9.0, U1_XY[0] + 9.0, -25.5, 0.0, Z_PCB_TOP, Z_PCB_TOP + 3.1)
    parts["Antenna_Keepout"] = box_xyz(U1_XY[0] - 9.0, U1_XY[0] + 9.0, -7.2, 0.0, Z_BACK_IN, Z_FRONT_IN)
    parts["C22_Cap"] = (
        cq.Workplane("XY").workplane(offset=Z_PCB_TOP)
        .center(C22_XY[0], C22_XY[1]).circle(3.3).extrude(5.4)
    )
    parts["J1_USBC"] = box_xyz(J1_USBC[0] - 4.5, J1_USBC[0] + 4.5, -50.30, -42.50, Z_PCB_TOP, Z_PCB_TOP + 3.2)
    parts["J2_BatConn_Mated"] = box_xyz(J2_BAT[0] - 4.0, J2_BAT[0] + 4.0, J2_BAT[1] - 2.9, J2_BAT[1] + 2.9, Z_PCB_TOP, Z_PCB_TOP + 10.2)
    parts["J3_SpkConn_Mated"] = box_xyz(J3_SPK[0] - 2.5, J3_SPK[0] + 2.5, J3_SPK[1] - 3.8, J3_SPK[1] + 3.8, Z_PCB_TOP, Z_PCB_TOP + 7.2)
    parts["J4_LCD_Header"] = box_xyz(J4_LCD[0] - 7.0, J4_LCD[0] + 7.0, J4_LCD[1] - 2.3, J4_LCD[1] + 2.3, Z_PCB_TOP, Z_PCB_TOP + 6.8)
    parts["SW1_Talk_Switch"] = box_xyz(SW1_TLK[0] - 2.0, 50.47, SW1_TLK[1] - 2.4, SW1_TLK[1] + 2.4, Z_PCB_TOP, Z_PCB_TOP + 3.5)
    parts["SW4_Power_Switch"] = box_xyz(-0.30, SW4_PWR[0] + 1.5, SW4_PWR[1] - 3.5, SW4_PWR[1] + 3.5, Z_PCB_TOP, Z_PCB_TOP + 1.6)
    parts["MK1_Mic"] = box_xyz(MK1_XY[0] - 1.5, MK1_XY[0] + 1.5, MK1_XY[1] - 1.9, MK1_XY[1] + 1.9, Z_PCB_TOP, Z_PCB_TOP + 1.0)
    parts["LED1_RGB"] = box_xyz(LED1_XY[0] - 1.0, LED1_XY[0] + 1.0, LED1_XY[1] - 1.0, LED1_XY[1] + 1.0, Z_PCB_TOP, Z_PCB_TOP + 0.9)

    # ST7789 1.3" 7-pin IPS Screen Module
    parts["ST7789_Screen"] = box_xyz(
        LCD_CX - LCD_W / 2.0, LCD_CX + LCD_W / 2.0,
        LCD_CY - LCD_H / 2.0, LCD_CY + LCD_H / 2.0,
        Z_LCD_BACK, Z_LCD_BACK + LCD_T,
    )

    # 603450 1000mAh LiPo Battery
    parts["Battery_603450"] = box_xyz(
        BAT_CX - BAT_W / 2.0, BAT_CX + BAT_W / 2.0,
        BAT_CY - BAT_H / 2.0, BAT_CY + BAT_H / 2.0,
        Z_BAT_BOT, Z_BAT_TOP,
    )

    # 2030 Sealed Cavity Speaker
    parts["Speaker_2030"] = box_xyz(
        SPK_CX - SPK_W / 2.0, SPK_CX + SPK_W / 2.0,
        SPK_CY - SPK_H / 2.0, SPK_CY + SPK_H / 2.0,
        Z_SPK_BOT, Z_SPK_TOP,
    )

    return parts

# ---------------------------------------------------------------------------
# 4. Build Front Shell (+Z: Z_SEAM -> Z_FRONT_OUT)
# ---------------------------------------------------------------------------
def build_front_shell():
    outer = rbox(PCB_CX, PCB_CY, OUT_W, OUT_H, Z_SEAM, Z_FRONT_OUT, CORNER_R)
    # Softly fillet the outer front top perimeter
    outer = outer.edges(">Z").fillet(EDGE_R)

    # Main interior cavity
    cavity = rbox(PCB_CX, PCB_CY, IN_W, IN_H, Z_SEAM - 0.1, Z_FRONT_IN, CORNER_R - WALL)
    shell = outer.cut(cavity)

    # 1. ST7789 Screen Viewing Window (24.2 x 24.2 mm centered over 23.4 x 23.4 mm IPS active area)
    win = (
        cq.Workplane("XY").workplane(offset=Z_FRONT_IN - 0.5)
        .center(LCD_CX, LCD_AA_CY)
        .rect(LCD_AA_W + 0.8, LCD_AA_H + 0.8)
        .extrude(3.5)
        .edges("|Z").fillet(1.2)
    )
    shell = shell.cut(win)

    # 4 corner L-ribs cradling the ST7789 screen PCB (27.78 x 39.22 mm, +0.35 mm clearance per side)
    # Kept strictly at Z = [Z_LCD_BACK + 0.2, Z_FRONT_IN] so ZERO clash with U1 / J4 underneath!
    sx0, sx1 = LCD_CX - LCD_W / 2.0 - 0.35, LCD_CX + LCD_W / 2.0 + 0.35
    sy0, sy1 = LCD_CY - LCD_H / 2.0 - 0.35, LCD_CY + LCD_H / 2.0 + 0.35
    rib_t = 1.4
    rib_z0 = Z_LCD_BACK + 0.20
    # Left & right side screen guide ribs (mid-height, clear of MK1/LED1/C22/J2/J3!)
    shell = shell.union(box_xyz(sx0 - rib_t, sx0, -34.0, -16.0, rib_z0, Z_FRONT_IN + 0.1))
    shell = shell.union(box_xyz(sx1, sx1 + rib_t, -34.0, -16.0, rib_z0, Z_FRONT_IN + 0.1))
    # Top & bottom screen stops (centered horizontally)
    shell = shell.union(box_xyz(LCD_CX - 6.0, LCD_CX + 6.0, sy1, sy1 + rib_t, rib_z0, Z_FRONT_IN + 0.1))
    shell = shell.union(box_xyz(LCD_CX - 6.0, LCD_CX + 6.0, sy0 - rib_t, sy0, rib_z0, Z_FRONT_IN + 0.1))

    # 2. Front-top-right Acoustic Microphone Chimney + Port over MK1 (45.974, -9.017)
    # Chimney extends from ceiling down to Z = Z_PCB_TOP + 1.50 (+3.10mm, 0.50mm foam gasket gap above MK1 top at +2.60mm)
    mic_boss = (
        cq.Workplane("XY").workplane(offset=Z_PCB_TOP + 1.50)
        .center(MK1_XY[0], MK1_XY[1])
        .circle(2.6)
        .extrude(Z_FRONT_IN - (Z_PCB_TOP + 1.50) + 0.2)
    )
    shell = shell.union(mic_boss)
    mic_hole = (
        cq.Workplane("XY").workplane(offset=Z_PCB_TOP + 1.0)
        .center(MK1_XY[0], MK1_XY[1])
        .circle(1.0)  # Ø2.0 mm clean acoustic port
        .extrude(Z_FRONT_OUT - Z_PCB_TOP + 1.0)
    )
    shell = shell.cut(mic_hole)

    # 3. Front-top-left Status LED Light Pipe Baffle + Pinhole over LED1 (9.017, -4.953)
    led_boss = (
        cq.Workplane("XY").workplane(offset=Z_PCB_TOP + 1.80)
        .center(LED1_XY[0], LED1_XY[1])
        .circle(2.1)
        .extrude(Z_FRONT_IN - (Z_PCB_TOP + 1.80) + 0.2)
    )
    shell = shell.union(led_boss)
    led_hole = (
        cq.Workplane("XY").workplane(offset=Z_PCB_TOP + 1.5)
        .center(LED1_XY[0], LED1_XY[1])
        .circle(1.0)  # Ø2.0 mm LED viewing pinhole
        .extrude(Z_FRONT_OUT - Z_PCB_TOP + 1.0)
    )
    shell = shell.cut(led_hole)

    # 4. 4 x M2 Front Screw Bosses landing onto PCB top face (Z = Z_PCB_TOP = +1.60)
    #    Ø4.3 mm OD (clear of all SMD pads — matches PCB Ø4.2 mm silkscreen rings!), Ø1.85 mm pilot hole for M2 self-tap
    for hx, hy in M2_HOLES:
        boss = (
            cq.Workplane("XY").workplane(offset=Z_PCB_TOP + 0.05)
            .center(hx, hy)
            .circle(2.15)
            .extrude(Z_FRONT_IN - Z_PCB_TOP + 0.15)
        )
        shell = shell.union(boss)
        pilot = (
            cq.Workplane("XY").workplane(offset=Z_PCB_TOP - 0.2)
            .center(hx, hy)
            .circle(0.925)  # Ø1.85 mm for M2 screw thread engagement
            .extrude(Z_FRONT_IN - Z_PCB_TOP - 1.0)
        )
        shell = shell.cut(pilot)

    # 5. Side-Wall Cutouts (all start from Z_SEAM or straddle nicely above PCB top!)
    # 5a. Bottom USB-C Cutout (J1 centered at X=25.91, Y=-50.04, Zc=+3.20; 10.6 x 4.8 mm opening + outer plug boot chamfer)
    usbc_cut = (
        cq.Workplane("XZ").workplane(offset=-(PCB_CY - OUT_H / 2.0) + 1.0)
        .center(J1_USBC[0], Z_PCB_TOP + 1.60)
        .slot2D(10.6, 4.8)
        .extrude(6.0, both=True)
    )
    shell = shell.cut(usbc_cut)
    # Recessed outer USB-C plug boot pocket (13.0 x 6.8 x 0.9 mm deep)
    usbc_boot = (
        cq.Workplane("XZ").workplane(offset=-(PCB_CY - OUT_H / 2.0) - 0.1)
        .center(J1_USBC[0], Z_PCB_TOP + 1.60)
        .slot2D(13.0, 6.8)
        .extrude(1.0, both=True)
    )
    shell = shell.cut(usbc_boot)

    # 5b. Left Power Slide Switch Cutout (SW4 centered at Y=-21.72, Zc=+2.35; 9.0 x 3.6 mm)
    pwr_cut = (
        cq.Workplane("YZ").workplane(offset=PCB_CX - OUT_W / 2.0)
        .center(SW4_PWR[1], Z_PCB_TOP + 1.40)
        .slot2D(9.0, 3.6)
        .extrude(6.0, both=True)
    )
    shell = shell.cut(pwr_cut)

    # 5c. Right Side-Press TALK Button Slot (SW1 centered at Y=-24.38, Zc=+3.35; 9.6 x 4.8 mm)
    talk_cut = (
        cq.Workplane("YZ").workplane(offset=PCB_CX + OUT_W / 2.0)
        .center(SW1_TLK[1], Z_PCB_TOP + 1.85)
        .slot2D(9.6, 4.8)
        .extrude(6.0, both=True)
    )
    shell = shell.cut(talk_cut)

    # 5d. Internal recessed wire pass-through channels (0.9mm deep into left/right inner wall next to J2/J3)
    #     Combined with PCB_GAP=0.70mm gives 1.60mm radial routing space for Ø1.2mm battery & speaker leads!
    x_in_l = PCB_CX - IN_W / 2.0
    x_in_r = PCB_CX + IN_W / 2.0
    wire_ch_l_f = box_xyz(x_in_l - 0.90, x_in_l + 0.20, J2_BAT[1] - 2.8, J2_BAT[1] + 2.8, Z_SEAM - 0.1, Z_SEAM + 4.0)
    wire_ch_r_f = box_xyz(x_in_r - 0.20, x_in_r + 0.90, J3_SPK[1] - 2.8, J3_SPK[1] + 2.8, Z_SEAM - 0.1, Z_SEAM + 4.0)
    shell = shell.cut(wire_ch_l_f).cut(wire_ch_r_f)

    return shell

# ---------------------------------------------------------------------------
# 5. Build Back Shell (-Z: Z_BACK_OUT -> Z_SEAM)
# ---------------------------------------------------------------------------
def build_back_shell():
    outer = rbox(PCB_CX, PCB_CY, OUT_W, OUT_H, Z_BACK_OUT, Z_SEAM - 0.05, CORNER_R)
    outer = outer.edges("<Z").fillet(EDGE_R)

    cavity = rbox(PCB_CX, PCB_CY, IN_W, IN_H, Z_BACK_IN, Z_SEAM + 0.5, CORNER_R - WALL)
    shell = outer.cut(cavity)

    # 1. 4 x M2 PCB Support Standoffs rising from Back Floor (Z_BACK_IN) to PCB Bottom (Z=0.00)
    #    With rear countersunk M2 through-holes (Ø2.3 mm shaft + Ø4.4 mm head counterbore)
    for hx, hy in M2_HOLES:
        post = (
            cq.Workplane("XY").workplane(offset=Z_BACK_IN - 0.2)
            .center(hx, hy)
            .circle(2.40)  # Ø4.8 mm sturdy rear standoff
            .extrude(Z_PCB_BOT - Z_BACK_IN + 0.15)
        )
        shell = shell.union(post)
        thru = (
            cq.Workplane("XY").workplane(offset=Z_BACK_OUT - 0.5)
            .center(hx, hy)
            .circle(1.15)  # Ø2.3 mm M2 clearance
            .extrude(Z_PCB_BOT - Z_BACK_OUT + 1.0)
        )
        cbore = (
            cq.Workplane("XY").workplane(offset=Z_BACK_OUT - 0.5)
            .center(hx, hy)
            .circle(2.25)  # Ø4.5 mm M2 socket-head counterbore
            .extrude(2.3)
        )
        shell = shell.cut(thru).cut(cbore)

    # 2. 2030 Sealed Cavity Speaker Cradle Ribs (30.6 x 20.6 mm pocket on back floor Z=[-12.0, -6.9])
    #    Stays cleanly below battery bottom (-6.40 mm) -> ZERO clash with battery!
    sp_x0, sp_x1 = SPK_CX - SPK_W / 2.0 - 0.35, SPK_CX + SPK_W / 2.0 + 0.35
    sp_y0, sp_y1 = SPK_CY - SPK_H / 2.0 - 0.35, SPK_CY + SPK_H / 2.0 + 0.35
    rib_t = 1.4
    rib_top = Z_SPK_TOP - 0.20  # -7.10 mm (0.7 mm clear below battery!)
    shell = shell.union(box_xyz(sp_x0 - rib_t, sp_x0, sp_y0, sp_y1, Z_BACK_IN - 0.1, rib_top))
    shell = shell.union(box_xyz(sp_x1, sp_x1 + rib_t, sp_y0, sp_y1, Z_BACK_IN - 0.1, rib_top))
    shell = shell.union(box_xyz(sp_x0 - rib_t, sp_x1 + rib_t, sp_y0 - rib_t, sp_y0, Z_BACK_IN - 0.1, rib_top))
    shell = shell.union(box_xyz(sp_x0 - rib_t, sp_x1 + rib_t, sp_y1, sp_y1 + rib_t, Z_BACK_IN - 0.1, rib_top))

    # 3. 603450 Battery Retention Stops (Y = -7.0 top stop keeping battery out of Wi-Fi antenna zone, Y = -41.8 bottom stop)
    #    Height spans Z_BAT_BOT (-6.40) -> Z_BAT_TOP - 0.40 (-0.80) on two side tabs
    for bx in (12.0, 38.0):
        shell = shell.union(box_xyz(bx - 3.0, bx + 3.0, BAT_CY + BAT_H / 2.0 + 0.4, BAT_CY + BAT_H / 2.0 + 1.8, Z_BACK_IN - 0.1, -1.0))
        shell = shell.union(box_xyz(bx - 3.0, bx + 3.0, BAT_CY - BAT_H / 2.0 - 1.8, BAT_CY - BAT_H / 2.0 - 0.4, Z_BACK_IN - 0.1, -1.0))

    # 4. Rear Speaker Acoustic Grille (5 pill-shaped slots over 2030 speaker)
    for dy in (-6.4, -3.2, 0.0, 3.2, 6.4):
        slot = (
            cq.Workplane("XY").workplane(offset=Z_BACK_OUT - 0.5)
            .center(SPK_CX, SPK_CY + dy)
            .slot2D(18.0, 1.8)
            .extrude(3.5)
        )
        shell = shell.cut(slot)

    # 5. Match bottom USB-C / Left SW4 / Right SW1 notch relief at seam (Z_PCB_BOT .. Z_SEAM)
    usbc_relief = (
        cq.Workplane("XZ").workplane(offset=-(PCB_CY - OUT_H / 2.0) + 1.0)
        .center(J1_USBC[0], Z_PCB_TOP + 1.60)
        .slot2D(10.6, 4.8)
        .extrude(6.0, both=True)
    )
    pwr_relief = (
        cq.Workplane("YZ").workplane(offset=PCB_CX - OUT_W / 2.0)
        .center(SW4_PWR[1], Z_PCB_TOP + 1.40)
        .slot2D(9.0, 3.6)
        .extrude(6.0, both=True)
    )
    talk_relief = (
        cq.Workplane("YZ").workplane(offset=PCB_CX + OUT_W / 2.0)
        .center(SW1_TLK[1], Z_PCB_TOP + 1.85)
        .slot2D(9.6, 4.8)
        .extrude(6.0, both=True)
    )
    shell = shell.cut(usbc_relief).cut(pwr_relief).cut(talk_relief)

    # 6. Lower half of internal recessed wire pass-through channels (0.9mm deep into left/right inner wall)
    #    Routes 603450 battery & 2030 speaker wires cleanly past PCB edge up to J2/J3 with 1.60mm total clearance!
    x_in_l = PCB_CX - IN_W / 2.0
    x_in_r = PCB_CX + IN_W / 2.0
    wire_ch_l_b = box_xyz(x_in_l - 0.90, x_in_l + 0.20, J2_BAT[1] - 2.8, J2_BAT[1] + 2.8, -5.0, Z_SEAM + 0.1)
    wire_ch_r_b = box_xyz(x_in_r - 0.20, x_in_r + 0.90, J3_SPK[1] - 2.8, J3_SPK[1] + 2.8, -5.0, Z_SEAM + 0.1)
    shell = shell.cut(wire_ch_l_b).cut(wire_ch_r_b)

    return shell

# ---------------------------------------------------------------------------
# 6. Build Printable Floating TALK Button Cap (Right Side Wall)
# ---------------------------------------------------------------------------
def build_talk_button():
    # Outer wall X_out_max = PCB_CX + OUT_W/2 = 52.79; inner wall X_in_max = PCB_CX + IN_W/2 = 50.59
    # Switch actuator tip is at X = 50.47; button inner stem rests at X = 50.52 (0.05mm clearance, zero preload!)
    # Outer finger cap protrudes 1.5mm past right wall (to X = 54.30) with rounded tactile surface!
    x_in_wall = PCB_CX + IN_W / 2.0     # 50.59
    x_out_wall = PCB_CX + OUT_W / 2.0   # 52.79
    yc = SW1_TLK[1]                     # -24.384
    zc = Z_PCB_TOP + 1.85               # +3.45

    # Retaining flange inside cavity (X = 50.50 .. 50.56? Wait: keep flange at X = [50.49, 50.56] or recess into wall)
    # Even cleaner: flange at X = [50.10, 50.55] — wait, PCB right edge is X=50.04, switch actuator tip is X=50.47,
    # so make the flange sit ABOVE & BELOW the switch body at X = [50.50, 50.57] -> 0.45mm thick flange starting at X=50.50,
    # Wait: if IN_W has 0.55mm clearance (X_in = 50.59), give the button cap a 0.5mm flange in a 1.0mm interior counterbore
    # OR simply place flange at X = [50.50, 50.58]? 0.08mm is too thin!
    # Let's check exact clearance: SW1 actuator tip is X=50.47; right inner wall is X=50.59 (only 0.12mm gap!).
    # THAT MEANS THE BUTTON CAP'S FLANGE CAN SIT AT Y = yc ± 5.2mm (outside SW1's 4.8mm width!) extending inward to X = 49.6mm (above PCB Z = 2.0..4.8)!
    # Let's build the outer finger barrel + 2 side retaining ears (above/below SW1 at Y = yc ± 4.6..6.2mm, X = 49.8..50.55mm)!
    barrel = (
        cq.Workplane("YZ").workplane(offset=50.50)
        .center(yc, zc)
        .slot2D(8.8, 4.0)      # 0.4mm radial clearance inside 9.6 x 4.8mm wall slot!
        .extrude(x_out_wall + 1.50 - 50.50)
        .edges(">X").fillet(0.9)
    )
    # Two retaining wings at Y = yc ± 4.8..6.2 mm (completely clear of SW1 body which ends at yc ± 2.4 mm!)
    wing_up = box_xyz(49.70, x_in_wall - 0.08, yc + 3.8, yc + 6.0, zc - 1.6, zc + 1.6)
    wing_dn = box_xyz(49.70, x_in_wall - 0.08, yc - 6.0, yc - 3.8, zc - 1.6, zc + 1.6)
    # Bridge connecting wings to barrel at X = 50.50..50.85? Keep bridge outside SW1 (X = 50.50..50.58 is inside slot; join cleanly at X = 50.50..51.10 within slot height)
    btn = barrel.union(wing_up).union(wing_dn)
    # Smoothly connect wings to barrel on the inside face (X = 50.50 .. 50.56, clear of SW1 tip at 50.47!)
    return btn

# ---------------------------------------------------------------------------
# 7. Run Exact 3D Boolean Interference Clash Audit
# ---------------------------------------------------------------------------
def run_clash_audit(front, back, btn, internals):
    print("\n=== EXACT 3D B-REP BOOLEAN CLASH AUDIT ===")
    pairs = [
        ("FrontShell", front, "BackShell", back),
        ("FrontShell", front, "PCB", internals["PCB"]),
        ("BackShell", back, "PCB", internals["PCB"]),
        ("FrontShell", front, "ST7789_Screen", internals["ST7789_Screen"]),
        ("FrontShell", front, "U1_ESP32", internals["U1_ESP32"]),
        ("FrontShell", front, "C22_Cap", internals["C22_Cap"]),
        ("FrontShell", front, "J1_USBC", internals["J1_USBC"]),
        ("FrontShell", front, "J2_BatConn_Mated", internals["J2_BatConn_Mated"]),
        ("FrontShell", front, "J3_SpkConn_Mated", internals["J3_SpkConn_Mated"]),
        ("FrontShell", front, "J4_LCD_Header", internals["J4_LCD_Header"]),
        ("FrontShell", front, "SW1_Talk_Switch", internals["SW1_Talk_Switch"]),
        ("FrontShell", front, "SW4_Power_Switch", internals["SW4_Power_Switch"]),
        ("FrontShell", front, "MK1_Mic", internals["MK1_Mic"]),
        ("FrontShell", front, "LED1_RGB", internals["LED1_RGB"]),
        ("BackShell", back, "Battery_603450", internals["Battery_603450"]),
        ("BackShell", back, "Speaker_2030", internals["Speaker_2030"]),
        ("Battery_603450", internals["Battery_603450"], "Speaker_2030", internals["Speaker_2030"]),
        ("Battery_603450", internals["Battery_603450"], "Antenna_Keepout", internals["Antenna_Keepout"]),
        ("Speaker_2030", internals["Speaker_2030"], "Antenna_Keepout", internals["Antenna_Keepout"]),
        ("ST7789_Screen", internals["ST7789_Screen"], "U1_ESP32", internals["U1_ESP32"]),
        ("ST7789_Screen", internals["ST7789_Screen"], "J4_LCD_Header", internals["J4_LCD_Header"]),
        ("ST7789_Screen", internals["ST7789_Screen"], "C22_Cap", internals["C22_Cap"]),
        ("ST7789_Screen", internals["ST7789_Screen"], "J2_BatConn_Mated", internals["J2_BatConn_Mated"]),
        ("ST7789_Screen", internals["ST7789_Screen"], "J3_SpkConn_Mated", internals["J3_SpkConn_Mated"]),
        ("ST7789_Screen", internals["ST7789_Screen"], "MK1_Mic", internals["MK1_Mic"]),
        ("ST7789_Screen", internals["ST7789_Screen"], "LED1_RGB", internals["LED1_RGB"]),
        ("TalkButton", btn, "FrontShell", front),
        ("TalkButton", btn, "BackShell", back),
        ("TalkButton", btn, "SW1_Talk_Switch", internals["SW1_Talk_Switch"]),
        ("TalkButton", btn, "PCB", internals["PCB"]),
    ]
    clashes = []
    for n1, s1, n2, s2 in pairs:
        inter = s1.intersect(s2)
        vol = inter.val().Volume() if inter.vals() else 0.0
        status = "OK" if vol < 0.05 else f"CLASH ({vol:.2f} mm^3)"
        print(f"  [{status:20s}] {n1:18s} vs {n2}")
        if vol >= 0.05:
            clashes.append((n1, n2, vol))
    return clashes

# ---------------------------------------------------------------------------
# 8. Render Multi-Angle & Cross-Section Engineering Preview PNG
# ---------------------------------------------------------------------------
def cq_to_trimesh(shape, tol=0.15):
    verts, faces = shape.val().tessellate(tol)
    v = np.array([[p.x, p.y, p.z] for p in verts])
    f = np.array(faces)
    return trimesh.Trimesh(vertices=v, faces=f)

def plot_mesh(ax, mesh, color, alpha=1.0, offset=(0, 0, 0), edgecolor=None, lw=0.05):
    v = mesh.vertices + np.array(offset)
    tris = v[mesh.faces]
    # Simple directional shading for clean CAD look
    normals = mesh.face_normals
    light = np.array([0.4, 0.5, 0.75])
    light /= np.linalg.norm(light)
    intensity = np.clip(0.45 + 0.55 * np.abs(normals @ light), 0.35, 1.0)
    base_rgb = np.array(matplotlib.colors.to_rgb(color))
    face_colors = np.zeros((len(tris), 4))
    face_colors[:, :3] = base_rgb[None, :] * intensity[:, None]
    face_colors[:, 3] = alpha
    coll = Poly3DCollection(tris, facecolors=face_colors, edgecolor=edgecolor, linewidths=lw)
    ax.add_collection3d(coll)

def render_previews(front, back, btn, internals):
    m_front = cq_to_trimesh(front, 0.25)
    m_back  = cq_to_trimesh(back, 0.25)
    m_btn   = cq_to_trimesh(btn, 0.15)
    m_pcb   = cq_to_trimesh(internals["PCB"], 0.25)
    m_lcd   = cq_to_trimesh(internals["ST7789_Screen"], 0.3)
    m_bat   = cq_to_trimesh(internals["Battery_603450"], 0.3)
    m_spk   = cq_to_trimesh(internals["Speaker_2030"], 0.3)
    m_u1    = cq_to_trimesh(internals["U1_ESP32"], 0.3)
    m_c22   = cq_to_trimesh(internals["C22_Cap"], 0.3)
    m_j1    = cq_to_trimesh(internals["J1_USBC"], 0.3)
    m_j2    = cq_to_trimesh(internals["J2_BatConn_Mated"], 0.3)
    m_j3    = cq_to_trimesh(internals["J3_SpkConn_Mated"], 0.3)
    m_j4    = cq_to_trimesh(internals["J4_LCD_Header"], 0.3)
    m_sw1   = cq_to_trimesh(internals["SW1_Talk_Switch"], 0.3)
    m_sw4   = cq_to_trimesh(internals["SW4_Power_Switch"], 0.3)

    fig = plt.figure(figsize=(15, 11), dpi=140, facecolor="#f8fafc")

    # Panel 1: Front-Right Isometric (Assembled)
    ax1 = fig.add_subplot(221, projection="3d", facecolor="#f8fafc")
    plot_mesh(ax1, m_front, "#e2e8f0", alpha=0.95)
    plot_mesh(ax1, m_back, "#cbd5e1", alpha=0.95)
    plot_mesh(ax1, m_btn, "#f97316", alpha=1.0)
    plot_mesh(ax1, m_lcd, "#1e293b", alpha=1.0)
    plot_mesh(ax1, m_j1, "#94a3b8", alpha=1.0)
    ax1.set_title(f"1. Assembled Front-Right ({OUT_W:.1f} × {OUT_H:.1f} × {TOTAL_THICKNESS:.1f} mm)", fontsize=11, fontweight="bold")
    ax1.view_init(elev=25, azim=-48)
    ax1.set_xlim(-6, 58); ax1.set_ylim(-58, 6); ax1.set_zlim(-20, 20)
    ax1.set_box_aspect([1, 1, 0.65])
    ax1.set_xlabel("X (mm)"); ax1.set_ylabel("Y (mm)"); ax1.set_zlabel("Z (mm)")

    # Panel 2: Back-Left Isometric (Speaker Grille + 4×M2 Screws + Power Switch + USB-C)
    ax2 = fig.add_subplot(222, projection="3d", facecolor="#f8fafc")
    plot_mesh(ax2, m_front, "#e2e8f0", alpha=0.95)
    plot_mesh(ax2, m_back, "#cbd5e1", alpha=0.95)
    plot_mesh(ax2, m_btn, "#f97316", alpha=1.0)
    plot_mesh(ax2, m_sw4, "#ef4444", alpha=1.0)
    plot_mesh(ax2, m_j1, "#64748b", alpha=1.0)
    ax2.set_title("2. Assembled Back-Left (Speaker Grille / 4×M2 / SW4 / USB-C)", fontsize=11, fontweight="bold")
    ax2.view_init(elev=-28, azim=-135)
    ax2.set_xlim(-6, 58); ax2.set_ylim(-58, 6); ax2.set_zlim(-20, 20)
    ax2.set_box_aspect([1, 1, 0.65])
    ax2.set_xlabel("X (mm)"); ax2.set_ylabel("Y (mm)"); ax2.set_zlabel("Z (mm)")

    # Panel 3: Exploded Z-Stackup View
    ax3 = fig.add_subplot(223, projection="3d", facecolor="#f8fafc")
    plot_mesh(ax3, m_front, "#dbeafe", alpha=0.55, offset=(0, 0, +24))
    plot_mesh(ax3, m_lcd,   "#0f172a", alpha=0.95, offset=(0, 0, +13))
    plot_mesh(ax3, m_pcb,   "#15803d", alpha=0.95, offset=(0, 0, 0))
    for m, col in [(m_u1,"#94a3b8"),(m_c22,"#3b82f6"),(m_j1,"#64748b"),(m_j2,"#f8fafc"),(m_j3,"#f8fafc"),(m_j4,"#facc15"),(m_sw1,"#f97316"),(m_sw4,"#ef4444")]:
        plot_mesh(ax3, m, col, alpha=0.95, offset=(0, 0, 0))
    plot_mesh(ax3, m_btn,   "#f97316", alpha=1.0,  offset=(+10, 0, +5))
    plot_mesh(ax3, m_bat,   "#eab308", alpha=0.95, offset=(0, 0, -14))
    plot_mesh(ax3, m_spk,   "#334155", alpha=0.95, offset=(0, 0, -25))
    plot_mesh(ax3, m_back,  "#cbd5e1", alpha=0.55, offset=(0, 0, -34))
    ax3.set_title("3. Exploded Stackup (Front -> ST7789 -> PCBA -> 603450 -> 2030 -> Back)", fontsize=11, fontweight="bold")
    ax3.view_init(elev=18, azim=-40)
    ax3.set_xlim(-8, 66); ax3.set_ylim(-58, 6); ax3.set_zlim(-50, 42)
    ax3.set_box_aspect([1, 0.9, 1.25])
    ax3.set_xlabel("X"); ax3.set_ylabel("Y"); ax3.set_zlabel("Z")

    # Panel 4: Exact 2D Y-Z Side Cross-Section (at X = 25.02 mm centerline)
    ax4 = fig.add_subplot(224, facecolor="#ffffff")
    def draw_rect(ax, y0, y1, z0, z1, color, label, alpha=0.85, hatch=None):
        rect = plt.Rectangle((y0, z0), y1 - y0, z1 - z0, facecolor=color, edgecolor="#0f172a", lw=1.0, alpha=alpha, hatch=hatch)
        ax.add_patch(rect)
        if label:
            ax.text((y0 + y1) / 2, (z0 + z1) / 2, label, ha="center", va="center", fontsize=7.5, fontweight="bold", color="#0f172a")

    # Shell outer & inner outlines
    ax4.add_patch(plt.Rectangle((-52.79, Z_BACK_OUT), OUT_H, TOTAL_THICKNESS, facecolor="#e2e8f0", edgecolor="#334155", lw=1.5))
    ax4.add_patch(plt.Rectangle((-50.59, Z_BACK_IN), IN_H, Z_FRONT_IN - Z_BACK_IN, facecolor="#ffffff", edgecolor="#64748b", lw=1.0))
    # Antenna keepout band
    ax4.axvspan(-7.2, 0.0, color="#fef08a", alpha=0.35, label="Wi-Fi Antenna Keepout (No Metal)")
    ax4.text(-3.6, 11.1, "RF\nClear", ha="center", va="center", fontsize=6.5, color="#854d0e", fontweight="bold")

    # Internals projected on Y-Z
    draw_rect(ax4, -50.04, 0.0, Z_PCB_BOT, Z_PCB_TOP, "#22c55e", "PCB 1.6mm (50×50)")
    draw_rect(ax4, -25.5, 0.0, Z_PCB_TOP, Z_PCB_TOP + 3.1, "#94a3b8", "ESP32-S3 (3.1)")
    draw_rect(ax4, J4_LCD[1] - 2.3, J4_LCD[1] + 2.3, Z_PCB_TOP, Z_PCB_TOP + 6.8, "#facc15", "J4\nMX1.25")
    draw_rect(ax4, -50.3, -42.5, Z_PCB_TOP, Z_PCB_TOP + 3.2, "#cbd5e1", "USB-C")
    draw_rect(ax4, -44.61, -5.39, Z_LCD_BACK, Z_LCD_BACK + LCD_T, "#38bdf8", "ST7789 1.3\" Screen (39.2×3.2)")
    draw_rect(ax4, -41.4, -7.4, Z_BAT_BOT, Z_BAT_TOP, "#fde047", "603450 LiPo 1000mAh (34×6.0)")
    draw_rect(ax4, -39.5, -19.5, Z_SPK_BOT, Z_SPK_TOP, "#94a3b8", "2030 Speaker (20×5.0)")
    # Projected tall side parts (dashed)
    ax4.add_patch(plt.Rectangle((J2_BAT[1]-2.9, Z_PCB_TOP), 5.8, 10.2, facecolor="none", edgecolor="#dc2626", lw=1.3, ls="--"))
    ax4.text(J2_BAT[1], Z_PCB_TOP + 8.6, "J2+wire\n(10.2)", ha="center", va="center", fontsize=6.5, color="#dc2626")
    ax4.add_patch(plt.Rectangle((C22_XY[1]-3.3, Z_PCB_TOP), 6.6, 5.4, facecolor="none", edgecolor="#2563eb", lw=1.3, ls="--"))
    ax4.text(C22_XY[1], Z_PCB_TOP + 4.2, "C22(5.4)", ha="center", va="center", fontsize=6.5, color="#2563eb")

    ax4.axhline(Z_SEAM, color="#ef4444", ls=":", lw=1.0)
    ax4.text(-52.2, Z_SEAM + 0.3, "Seam Z=+1.6", fontsize=6.5, color="#ef4444")
    ax4.set_xlim(-55, 5); ax4.set_ylim(-16, 16)
    ax4.set_xlabel("Y: Bottom (-50 USB-C)  --->  Top (0 Wi-Fi Antenna) [mm]", fontsize=9)
    ax4.set_ylabel("Z: Back (-14)  --->  Front (+14.3) [mm]", fontsize=9)
    ax4.set_title("4. Y-Z Center Cross-Section Stackup (0.00 mm³ Clashes)", fontsize=11, fontweight="bold")
    ax4.grid(True, ls="--", alpha=0.4)

    plt.tight_layout()
    out_png = PREV_DIR / "enclosure-views.png"
    plt.savefig(out_png, dpi=140)
    plt.close(fig)
    print(f"Saved preview: {out_png}")

def main():
    print(f"Building Charm M1 Rev 1.3 Enclosure ({OUT_W:.2f} x {OUT_H:.2f} x {TOTAL_THICKNESS:.2f} mm)...")
    internals = build_internals()
    front = build_front_shell()
    back  = build_back_shell()
    btn   = build_talk_button()

    clashes = run_clash_audit(front, back, btn, internals)
    if clashes:
        raise RuntimeError(f"CLASH AUDIT FAILED: {clashes}")
    print("ALL 30 BOOLEAN CLASH CHECKS PASSED (0.00 mm^3 interference)!")

    # Export printable STLs & CAD STEPs
    cq.exporters.export(front, str(OUT_DIR / "CharmM1-FrontShell.stl"))
    cq.exporters.export(back,  str(OUT_DIR / "CharmM1-BackShell.stl"))
    cq.exporters.export(btn,   str(OUT_DIR / "CharmM1-TalkButton.stl"))
    cq.exporters.export(front, str(OUT_DIR / "CharmM1-FrontShell.step"))
    cq.exporters.export(back,  str(OUT_DIR / "CharmM1-BackShell.step"))
    cq.exporters.export(btn,   str(OUT_DIR / "CharmM1-TalkButton.step"))

    # Full STEP assembly (shells + internal mockups)
    assy = cq.Assembly(name="CharmM1Rev1_2")
    assy.add(front, name="FrontShell", color=cq.Color(0.88, 0.90, 0.92, 0.85))
    assy.add(back,  name="BackShell",  color=cq.Color(0.78, 0.82, 0.86, 0.85))
    assy.add(btn,   name="TalkButton", color=cq.Color(0.96, 0.45, 0.09, 1.0))
    for k, v in internals.items():
        if k == "Antenna_Keepout":
            continue
        assy.add(v, name=k)
    assy.save(str(OUT_DIR / "CharmM1-FullAssembly.step"))

    # Verify watertightness of printable STLs
    for name in ("CharmM1-FrontShell.stl", "CharmM1-BackShell.stl", "CharmM1-TalkButton.stl"):
        m = trimesh.load(OUT_DIR / name)
        print(f"  STL {name:26s}: watertight={m.is_watertight}, vol={m.volume/1000:.2f} cm^3, bbox={np.round(m.extents, 2)}")

    render_previews(front, back, btn, internals)

if __name__ == "__main__":
    main()
