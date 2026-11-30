// ArrowFactory: app.js から既存の依存関係を受け取る。
// ローカルファイル起動を維持するため classic script として読み込む。
const createWhiteBoardArrowFactory = (fabric, canvas, line_param, arrow_param, ARROW_SNAP_TOL_PX, getGroupOptions) => {
    // ========================================
    // ArrowFactory
    // 矢印作成
    // ========================================
    class ArrowFactory{
      static drawing = false;
      static mode = null; // arrow | line
      static start = null;  // 線の開始位置 { x:n, y:n }
      static dashed = false;
      static previewLine = null;
      static previewHead = null;

      /**
       * 矢印作成
       */
      static create(x1, y1, x2, y2, dashed = false, snap = true){
        if (snap) {
          let end_snaped = ArrowFactory.snapArrowEndpointHV({x: x1, y: y1}, {x: x2, y: y2});
          x2 = end_snaped.x;
          y2 = end_snaped.y;
        }
        const angle = this.calculateAngle(x1, y1, x2, y2);
        const normalized = this.normalize(x1, y1, x2, y2, angle, dashed);
        return this.createGroup(normalized, angle, dashed);
      }

      /**
       * 矢印の角度を計算
       */
      static calculateAngle(x1, y1, x2, y2) {
        return Math.atan2(y2 - y1, x2 - x1) * 180 / Math.PI;
      }

      /**
       * 矩形情報を取得
       */
      static normalize(x1, y1, x2, y2, angle, dashed) {
        const tmpLine = new fabric.Line([x1, y1, x2, y2], {
          stroke: line_param.stroke,
          strokeWidth: line_param.strokeWidth,
          strokeLineCap: line_param.strokeLineCap,
          strokeDashArray: (dashed ? [8,6] : null),
          selectable: false,
          evented: false
        });
        const tmpHead = new fabric.Triangle({
          left: x2,
          top: y2,
          width: arrow_param.width,
          height: arrow_param.height,
          angle: angle + 90,
          fill: arrow_param.fill,
          stroke: arrow_param.stroke,
          strokeWidth: arrow_param.strokeWidth,
          originX: arrow_param.originX,
          originY: arrow_param.originY,
          selectable: false,
          evented: false
        });
        const brL = tmpLine.getBoundingRect(true, true);
        const brH = tmpHead.getBoundingRect(true, true);
        const minX = Math.min(brL.left, brH.left);
        const minY = Math.min(brL.top , brH.top );
        const p1 = { x: x1 - minX, y: y1 - minY };
        const p2 = { x: x2 - minX, y: y2 - minY };

        return {minX:minX, minY:minY, p1:p1, p2:p2};
      }

      /**
       * 矢印作成(線と矢印の組み合わせ)
       */
      static createGroup(normalized, angle, dashed) {
        const shaftLine = new fabric.Line(
          [normalized.p1.x, normalized.p1.y, normalized.p2.x, normalized.p2.y],
          {
            stroke: line_param.stroke,
            strokeWidth: line_param.strokeWidth,
            strokeLineCap: line_param.strokeLineCap,
            strokeDashArray: (dashed ? [8,6] : null)
          }
        );
        const arrowHead = new fabric.Triangle(
          {
            left: normalized.p2.x,
            top: normalized.p2.y,
            width: arrow_param.width,
            height: arrow_param.height,
            angle: angle + 90,
            fill: arrow_param.fill,
            stroke: arrow_param.stroke,
            strokeWidth: arrow_param.strokeWidth,
            originX: arrow_param.originX,
            originY: arrow_param.originY
          }
        );

        // 3) 線と矢印頭を含めた「全体の左上(minX,minY)」にグループを配置
        const arrowGroup = new fabric.Group(
          [shaftLine, arrowHead],
          {
            ...getGroupOptions(),
            left: normalized.minX,
            top : normalized.minY
          }
        );

        return arrowGroup;
      }

      /**
       * プレビュー描画
       */
      static begin(start, dashed = false, mode = 'arrow') {
        this.cancel();
        if (mode !== 'arrow' && mode !== 'line') {
          throw new Error('Invalid stroke mode: ' + mode);
        }

        this.drawing = true;
        this.mode = mode;
        this.start = { x: start.x, y: start.y };
        this.dashed = !!dashed;

        this.previewLine = new fabric.Line(
          [start.x,start.y,start.x,start.y],
          {
            stroke: line_param.stroke,
            strokeWidth: line_param.strokeWidth,
            strokeLineCap: line_param.strokeLineCap,
            opacity: .6,
            selectable: false,
            evented: false,
            excludeFromExport: true,
            strokeDashArray: dashed ? [8,6] : null
          }
        );
        canvas.add(this.previewLine);

        // 実線・点線では矢印頭を生成しない。
        if (mode === 'arrow') {
          this.previewHead = new fabric.Triangle({
            left: start.x,
            top: start.y,
            width: arrow_param.width,
            height: arrow_param.height,
            angle: 0,
            fill:arrow_param.fill,
            stroke: arrow_param.stroke,
            strokeWidth: arrow_param.strokeWidth,
            originX: arrow_param.originX,
            originY:arrow_param.originY,
            selectable: false,
            evented: false,
            excludeFromExport: true
          });
          canvas.add(this.previewHead);
        }
      }

      /**
       * プレビュー更新
       */
      static update(end) {
        if (!this.drawing || !this.previewLine || !this.start) return;

        const end_snaped = this.snapArrowEndpointHV(this.start, end);

        this.previewLine.set({
            x2: end_snaped.x,
            y2: end_snaped.y
        });

        if (this.previewHead) {
            this.previewHead.set({
                left: end_snaped.x,
                top: end_snaped.y,
                angle: this.calculateAngle(this.start.x, this.start.y, end_snaped.x, end_snaped.y) + 90
            });
        }
        this.previewLine.setCoords();
        this.previewHead?.setCoords();
      }

      /**
       * 描画を確定し、Canvas未追加の完成オブジェクトを返す。
       * クリック位置にもプレビューと同じスナップを適用する。
       * @returns {fabric.Group|fabric.Line|null}
       */
      static finish(end) {
        if (!this.drawing || !this.start) return null;
        const start = this.start;
        const snapped = this.snapArrowEndpointHV(start, end);
        const dashed = this.dashed;
        const mode = this.mode;
        let shape;
        try {
          if (mode === 'line') {
            shape = new fabric.Line([start.x, start.y, snapped.x, snapped.y], {
              stroke: line_param.stroke,
              strokeWidth: line_param.strokeWidth,
              strokeLineCap: line_param.strokeLineCap,
              strokeDashArray: dashed ? [8,6] : null
            });
          } else {
            // スナップ済みの終点を使うため、create()で再スナップしない。
            shape = this.create(start.x, start.y, snapped.x, snapped.y, dashed, false);
          }
        } finally {
          // ShapeManager.add() より先にプレビューを除去する。
          this.cancel();
        }
        return shape;
      }

      /** プレビューが一括選択に含まれないように判定する。 */
      static isPreview(obj) {
        return obj != null && (obj === this.previewLine || obj === this.previewHead);
      }

      /**
       * プレビュー破棄, 描画終了
       */
      static cancel() {
        if(this.previewLine){
          canvas.remove(this.previewLine);
          this.previewLine = null;
        }
        if(this.previewHead){
          canvas.remove(this.previewHead);
          this.previewHead = null;
        }
        this.drawing = false;
        this.mode = null;
        this.start = null;
        this.dashed = false;
      }

      /**
       * 矢印プレビューの終点スナップ（水平/垂直）
       * - 判定は「画面ピクセル」でのズレ量を基準にし、ズームに依らず一定の体感にする
       * - 始点 start と現在座標 pos から、水平or垂直に近い方へスナップした座標を返す
       * - 両方閾値内の場合は「より近い軸」にスナップ
       * @param {{x:number,y:number}} start  ワールド座標の始点
       * @param {{x:number,y:number}} pos    ワールド座標の現在位置
       * @returns {{x:number,y:number}} スナップ後の終点（ワールド座標）
       */
      static snapArrowEndpointHV(start, pos){
        // 画面ピクセル→ワールドの換算はズーム倍率で近似
        const z = canvas.getZoom() || 1;
        const tolWorld = ARROW_SNAP_TOL_PX / z;

        const dx = pos.x - start.x;
        const dy = pos.y - start.y;
        const adx = Math.abs(dx);
        const ady = Math.abs(dy);

        const snapH = (ady <= tolWorld); // 水平（y を揃える）
        const snapV = (adx <= tolWorld); // 垂直（x を揃える）

        if (!snapH && !snapV) return pos;

        // 両方内なら、より小さい誤差の軸を優先
        if (snapH && snapV){
          if (ady <= adx){
            return { x: pos.x, y: start.y }; // 水平優先
          }else{
            return { x: start.x, y: pos.y }; // 垂直優先
          }
        }
        if (snapH) return { x: pos.x, y: start.y };
        // snapV
        return { x: start.x, y: pos.y };
      }

    }
    return ArrowFactory;
};
